import { expect, test } from "bun:test";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { __testResetRemoteModelCatalog } from "@/agent/remote-model-catalog";
import {
  clearModelProviderCache,
  createOrUpdateProvider,
  createProvider,
  deleteProvider,
  listModelProviders,
  refreshByokProviders,
  removeProviderByName,
  updateProvider,
} from "@/backend/api/providers";
import {
  __testSetBackend,
  getBackend,
  getBackendForMode,
} from "@/backend/backend";
import { settingsManager } from "@/settings-manager";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import {
  buildListModelsResponse,
  resolveModelForUpdateWithInventory,
} from "@/websocket/listener/commands/model-toolset";

setupRuntimeModelCatalogFixture();

test("list_models shares provider requests and reloads aliases on forced refresh", async () => {
  let providerRequests = 0;
  let providerName = "first-provider";
  let providerBaseUrl: string | undefined;
  const proxyModels = [
    { handle: "other-provider/example" },
    {
      handle: "other-provider/restricted",
      reasoning_capabilities: { supported_efforts: [] },
    },
  ].map((model) => ({
    provider_category: "byok",
    provider_type: "openai",
    ...model,
  }));
  const provider = () => ({
    id: providerName,
    name: providerName,
    provider_type: "openai",
    provider_category: "byok",
    base_url: providerBaseUrl,
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/v1/models/"))
        return Response.json(proxyModels);
      if (!url.pathname.includes("/v1/providers")) return Response.json([]);
      if (url.pathname.endsWith("/refresh")) {
        providerBaseUrl = "https://proxy.example.com/v1";
        return Response.json(provider());
      }
      if (request.method === "DELETE") {
        providerName = "";
        return new Response(null, { status: 204 });
      }
      if (request.method === "POST" || request.method === "PATCH") {
        const body = (await request.json()) as {
          name?: string;
          base_url?: string;
        };
        providerName = body.name ?? providerName;
        providerBaseUrl = body.base_url;
        return Response.json(provider());
      }
      providerRequests++;
      const filter = url.searchParams.get("name");
      return Response.json(
        providerName && (!filter || filter === providerName)
          ? [provider()]
          : [],
      );
    },
  });
  const previousBackend = getBackend();
  const wasReady = settingsManager.isReady;
  const originalBaseUrl = process.env.LETTA_BASE_URL;
  const originalKey = process.env.LETTA_API_KEY;
  process.env.LETTA_BASE_URL = server.url.origin;
  process.env.LETTA_API_KEY = "test-provider-cache-key";
  __testSetBackend(getBackendForMode("api"));
  clearModelProviderCache();
  clearAvailableModelsCache();
  try {
    await settingsManager.initialize();
    const [first, concurrent] = await Promise.all([
      buildListModelsResponse("first"),
      buildListModelsResponse("concurrent"),
    ]);
    expect(first.byok_provider_aliases?.["first-provider"]).toBe("openai");
    expect(concurrent.byok_provider_aliases?.["first-provider"]).toBe("openai");
    expect(providerRequests).toBe(1);
    providerName = "replacement-provider";
    const warm = await buildListModelsResponse("warm");
    expect(warm.byok_provider_aliases?.["first-provider"]).toBe("openai");
    expect(providerRequests).toBe(1);
    const refreshed = await buildListModelsResponse("refresh", {
      forceRefresh: true,
    });
    expect(refreshed.byok_provider_aliases?.["replacement-provider"]).toBe(
      "openai",
    );
    expect(refreshed.byok_provider_aliases?.["first-provider"]).toBeUndefined();
    const countAfterRefresh = providerRequests;
    expect(countAfterRefresh).toBeGreaterThan(1);
    await buildListModelsResponse("warm-again");
    expect(providerRequests).toBe(countAfterRefresh);

    process.env.LETTA_BASE_URL = `${server.url.origin}/other-scope`;
    providerName = "other-provider";
    const other = await buildListModelsResponse("other-scope");
    expect(other.byok_provider_aliases?.["other-provider"]).toBe("openai");
    expect(
      other.byok_provider_aliases?.["replacement-provider"],
    ).toBeUndefined();
    expect(providerRequests).toBe(countAfterRefresh + 1);

    await refreshByokProviders();
    expect((await listModelProviders())[0]?.base_url).toBe(
      "https://proxy.example.com/v1",
    );
    const { entries } = await buildListModelsResponse("proxy-reasoning");
    const handle = proxyModels[0]?.handle;
    const high = entries?.find(
      (entry) =>
        entry.handle === handle &&
        entry.updateArgs?.reasoning_effort === "high",
    );
    if (!high) throw new Error("Missing proxy reasoning tier");
    expect(
      await resolveModelForUpdateWithInventory({
        model_id: high.id,
        model_handle: high.handle,
      }),
    ).toMatchObject({ handle, updateArgs: { reasoning_effort: "high" } });
    expect(
      entries
        ?.filter((entry) => entry.handle === proxyModels[1]?.handle)
        .map((entry) => entry.updateArgs?.reasoning_effort),
    ).toEqual([null]);

    const created = await createProvider(
      "openai",
      "created-provider",
      "test-key",
    );
    expect((await listModelProviders()).map(({ name }) => name)).toEqual([
      "created-provider",
    ]);

    await updateProvider(
      created.id,
      "updated-key",
      undefined,
      undefined,
      undefined,
      "https://updated.example",
    );
    expect((await listModelProviders())[0]?.base_url).toBe(
      "https://updated.example",
    );

    await createOrUpdateProvider(
      "openai",
      created.name,
      "upserted-key",
      undefined,
      undefined,
      undefined,
      "https://upserted.example",
    );
    expect((await listModelProviders())[0]?.base_url).toBe(
      "https://upserted.example",
    );

    await removeProviderByName(created.name);
    expect(await listModelProviders()).toEqual([]);

    const recreated = await createOrUpdateProvider(
      "openai",
      created.name,
      "recreated-key",
    );
    expect((await listModelProviders())[0]?.id).toBe(recreated.id);
    await deleteProvider(recreated.id);
    expect(await listModelProviders()).toEqual([]);
  } finally {
    if (originalBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
    else process.env.LETTA_BASE_URL = originalBaseUrl;
    if (originalKey === undefined) delete process.env.LETTA_API_KEY;
    else process.env.LETTA_API_KEY = originalKey;
    __testSetBackend(previousBackend);
    clearModelProviderCache();
    clearAvailableModelsCache();
    __testResetRemoteModelCatalog();
    await server.stop(true);
    if (!wasReady) await settingsManager.reset();
  }
});
