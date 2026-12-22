import { type Mock, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAvailableModelsCache } from "@/agent/available-models";
import type { CatalogModel } from "@/agent/model-catalog";
import { __testResetRemoteModelCatalog } from "@/agent/remote-model-catalog";
import { __testSetBackend, APIBackend } from "@/backend";
import { LETTA_CLOUD_API_URL } from "@/backend/api/cloud-url";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { settingsManager } from "@/settings-manager";
import fixture from "@/test-utils/fixtures/runtime-model-catalog.json";

const ENV_KEYS = [
  "HOME",
  "LETTA_CONFIG_DIR",
  "LETTA_BASE_URL",
  "LETTA_API_KEY",
  "LETTA_MODEL_CATALOG_CACHE_DIR",
] as const;

function toRemoteEntry(model: CatalogModel) {
  const {
    context_window: contextWindow,
    max_output_tokens: maxOutputTokens,
    ...config
  } = model.updateArgs ?? {};
  return {
    id: model.id,
    handle: model.handle,
    label: model.label,
    brand: model.handle.split("/")[0],
    description: model.description,
    maxContextWindow:
      typeof contextWindow === "number" ? contextWindow : 200_000,
    ...(typeof contextWindow === "number" ? { contextWindow } : {}),
    ...(typeof maxOutputTokens === "number" ? { maxOutputTokens } : {}),
    ...(model.isDefault ? { isDefault: true } : {}),
    config,
  };
}

export interface ForbiddenModelsCloud {
  requests: string[];
  fetch: Mock<typeof fetch>;
  restore(): Promise<void>;
}

export async function installForbiddenModelsCloud(
  baseUrl = LETTA_CLOUD_API_URL,
): Promise<ForbiddenModelsCloud> {
  const previousEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  const previousMode = resolveBackendMode();
  const home = mkdtempSync(join(tmpdir(), "forbidden-models-"));
  process.env.HOME = home;
  process.env.LETTA_CONFIG_DIR = join(home, ".letta");
  process.env.LETTA_BASE_URL = baseUrl;
  process.env.LETTA_API_KEY = "test-api-key";
  process.env.LETTA_MODEL_CATALOG_CACHE_DIR = join(home, "cache");
  await settingsManager.reset();
  await settingsManager.initialize();
  setConfiguredBackendMode("api");
  __testSetBackend(new APIBackend());
  __testResetRemoteModelCatalog();
  clearAvailableModelsCache();

  const requests: string[] = [];
  const catalog = {
    models: (fixture.models as CatalogModel[]).map(toRemoteEntry),
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: Parameters<typeof fetch>[0],
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(/\/+$/, "");
    requests.push(path);
    if (path === "/v1/models/catalog") {
      return Response.json(catalog);
    }
    if (path === "/v1/models") {
      return Response.json({ detail: "Forbidden" }, { status: 403 });
    }
    return Response.json({ detail: "Not found" }, { status: 404 });
  }) as typeof fetch);

  return {
    requests,
    fetch: fetchSpy,
    async restore() {
      fetchSpy.mockRestore();
      __testResetRemoteModelCatalog();
      clearAvailableModelsCache();
      __testSetBackend(null);
      setConfiguredBackendMode(previousMode);
      await settingsManager.reset();
      for (const key of ENV_KEYS) {
        const value = previousEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}
