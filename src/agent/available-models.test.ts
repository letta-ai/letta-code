import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Backend } from "@/backend";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";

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

    listModelsImpl = async () => [{ handle: "anthropic/claude-sonnet-4-5" }];
    const resultB = await getAvailableModelHandles();
    expect([...resultB.handles]).toEqual(["anthropic/claude-sonnet-4-5"]);

    wedged.resolve([]);
    await fetchA;
    expect([...(getCachedModelHandles() ?? [])]).toEqual([
      "anthropic/claude-sonnet-4-5",
    ]);
  });
});
