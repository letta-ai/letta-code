import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Backend } from "@/backend";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import {
  type ForbiddenModelsCloud,
  installForbiddenModelsCloud,
} from "@/test-utils/forbidden-models-cloud";

type FakeModel = {
  display_name?: string;
  handle: string;
  max_context_window?: number;
  max_tokens?: number;
  model?: string;
  model_endpoint?: string;
  name?: string;
  provider_category?: "base" | "byok";
  provider_type?: string;
};

let listModelsImpl: () => Promise<FakeModel[]> = async () => [];

class AvailableModelsTestBackend extends FakeHeadlessBackend {
  override async listModels(): ReturnType<Backend["listModels"]> {
    return listModelsImpl() as ReturnType<Backend["listModels"]>;
  }
}

const {
  clearAvailableModelsCache,
  getAvailableModelHandles,
  getCachedModelHandles,
  getModelContextWindow,
} = await import("@/agent/available-models");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("available-models cache semantics", () => {
  beforeEach(() => {
    clearAvailableModelsCache();
    listModelsImpl = async () => [];
    __testSetBackend(new AvailableModelsTestBackend());
  });

  afterEach(() => {
    clearAvailableModelsCache();
    __testSetBackend(null);
  });

  test("a fetch that started before a cache clear cannot commit stale results", async () => {
    const preConnect = deferred<FakeModel[]>();
    listModelsImpl = () => preConnect.promise;

    const fetchA = getAvailableModelHandles();

    clearAvailableModelsCache();

    const postConnect = deferred<FakeModel[]>();
    listModelsImpl = () => postConnect.promise;
    const fetchB = getAvailableModelHandles();

    preConnect.resolve([]);
    await fetchA;

    expect(getCachedModelHandles()).toBeNull();

    postConnect.resolve([{ handle: "openai/gpt-4o" }]);
    const resultB = await fetchB;
    expect([...resultB.handles]).toEqual(["openai/gpt-4o"]);

    expect([...(getCachedModelHandles() ?? [])]).toEqual(["openai/gpt-4o"]);

    listModelsImpl = async () => {
      throw new Error("must be served from cache");
    };
    const cached = await getAvailableModelHandles();
    expect(cached.source).toBe("cache");
    expect([...cached.handles]).toEqual(["openai/gpt-4o"]);
  });

  test("clearAvailableModelsCache drops the inflight fetch so the next call refetches", async () => {
    const wedged = deferred<FakeModel[]>();
    listModelsImpl = () => wedged.promise;
    const fetchA = getAvailableModelHandles();

    clearAvailableModelsCache();

    listModelsImpl = async () => [{ handle: "anthropic/claude-sonnet-4-6" }];
    const resultB = await getAvailableModelHandles();
    expect([...resultB.handles]).toEqual(["anthropic/claude-sonnet-4-6"]);

    wedged.resolve([]);
    await fetchA;
    expect([...(getCachedModelHandles() ?? [])]).toEqual([
      "anthropic/claude-sonnet-4-6",
    ]);
  });
});

describe("available-models when GET /v1/models is forbidden", () => {
  let cloud: ForbiddenModelsCloud | null = null;

  afterEach(async () => {
    await cloud?.restore();
    cloud = null;
  });

  test("falls back to the hosted catalog on Letta Cloud and caches it", async () => {
    cloud = await installForbiddenModelsCloud();

    const first = await getAvailableModelHandles();
    expect(first.handles.has("anthropic/claude-haiku-4-5")).toBe(true);
    expect(
      first.models.find((m) => m.handle === "anthropic/claude-haiku-4-5"),
    ).toMatchObject({
      providerCategory: "base",
      maxContextWindow: 180_000,
      maxOutputTokens: 64_000,
    });
    expect(await getModelContextWindow("anthropic/claude-opus-4-8")).toBe(
      950_000,
    );

    const second = await getAvailableModelHandles();
    expect(second.source).toBe("cache");
    expect(cloud.requests.filter((p) => p === "/v1/models")).toHaveLength(1);
    expect(
      cloud.requests.filter((p) => p === "/v1/models/catalog"),
    ).toHaveLength(1);
  });

  test("rethrows the 403 on a self-hosted server without requesting a catalog", async () => {
    cloud = await installForbiddenModelsCloud("https://letta.example.test");

    await expect(getAvailableModelHandles()).rejects.toMatchObject({
      status: 403,
    });
    expect(cloud.requests).not.toContain("/v1/models/catalog");
    expect(getCachedModelHandles()).toBeNull();
  });

  test("rethrows the 403 on a backend with a local model catalog", async () => {
    cloud = await installForbiddenModelsCloud();
    class LocalCatalogBackend extends FakeHeadlessBackend {
      override readonly capabilities = {
        ...new FakeHeadlessBackend().capabilities,
        localModelCatalog: true,
      };
      override async listModels(): ReturnType<Backend["listModels"]> {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }
    }
    __testSetBackend(new LocalCatalogBackend());

    await expect(getAvailableModelHandles()).rejects.toMatchObject({
      status: 403,
    });
    expect(cloud.requests).not.toContain("/v1/models/catalog");
  });
});
