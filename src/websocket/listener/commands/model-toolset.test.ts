import { expect, test } from "bun:test";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { __testResetRemoteModelCatalog } from "@/agent/remote-model-catalog";
import { clearModelProviderCache } from "@/backend/api/providers";
import {
  __testSetBackend,
  getBackend,
  getBackendForMode,
} from "@/backend/backend";
import { settingsManager } from "@/settings-manager";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { buildListModelsResponse } from "@/websocket/listener/commands/model-toolset";

setupRuntimeModelCatalogFixture();

test("list_models shares provider requests and reloads aliases on forced refresh", async () => {
  let providerRequests = 0;
  let providerName = "first-provider";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.endsWith("/v1/providers")) {
        providerRequests++;
        return Response.json([
          {
            id: providerName,
            name: providerName,
            provider_type: "openai",
            provider_category: "byok",
          },
        ]);
      }
      return Response.json([]);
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
