import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLocalModels } from "@/backend/local/local-model-config";
import {
  createOrUpdateLocalProvider,
  setLocalChatGPTOAuth,
} from "@/backend/local/local-provider-auth-store";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { resolvePiModelForAgent } from "./pi-model-factory";
import { LocalPiModelsRuntime } from "./pi-models-runtime";
import {
  PI_PROVIDER_SPECS,
  PI_TUI_DEFAULTLESS_PROVIDER_IDS,
  stripProviderHandlePrefix,
} from "./pi-provider-registry";

setupRuntimeModelCatalogFixture();

test("built-in provider defaults route to chat models", () => {
  const runtime = new LocalPiModelsRuntime();
  for (const { piProvider, defaultModel } of PI_PROVIDER_SPECS) {
    if (!piProvider) continue;
    if (PI_TUI_DEFAULTLESS_PROVIDER_IDS.has(piProvider)) {
      expect(runtime.getModels(piProvider)).toHaveLength(0);
      continue;
    }
    const id = stripProviderHandlePrefix(defaultModel, piProvider);
    expect(runtime.getModel(piProvider, id ?? ""), defaultModel).toMatchObject({
      provider: piProvider,
      type: "chat",
    });
  }
});

test("configured chat models resolve through the local catalog and model factory", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "pi-models-runtime-"));
  try {
    await createOrUpdateLocalProvider({
      storageDir,
      providerType: "anthropic",
      providerName: "lc-anthropic",
      apiKey: "test-key",
    });
    setLocalChatGPTOAuth(
      {
        type: "oauth",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      },
      storageDir,
    );
    const modelsRuntime = new LocalPiModelsRuntime({
      storageDir,
      fetchImpl: Object.assign(
        async () => {
          throw new Error("Offline catalog test");
        },
        { preconnect: fetch.preconnect },
      ),
    });
    const models = await listLocalModels(storageDir, { modelsRuntime });
    for (const [provider, id, api] of [
      ["anthropic", "claude-opus-5-6", "anthropic-messages"],
      ["openai-codex", "gpt-6.3-astra", "openai-codex-responses"],
    ] as const) {
      const handle = `${provider}/${id}`;
      const entry = models.find((model) => model.handle === handle);
      expect(entry, handle).toBeDefined();
      const resolved = await resolvePiModelForAgent(
        handle,
        { provider_type: entry?.provider_type },
        { localProviderAuthStorageDir: storageDir, modelsRuntime },
      );
      expect(resolved.model).toMatchObject({ provider, id, api });
    }
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
});
