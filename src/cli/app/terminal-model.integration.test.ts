import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { models } from "@/agent/model-catalog";
import { __testResetRemoteModelCatalog } from "@/agent/remote-model-catalog";
import { __testSetBackend, type Backend, getBackend } from "@/backend";
import { LocalBackend } from "@/backend/local";
import {
  sessionDisplayEffort,
  sessionModelVariants,
} from "@/cli/app/session-model-selection";
import { TerminalSession } from "@/cli/app/terminal-session";
import { waitFor } from "@/test-utils/listener-auth-fixture";
import {
  installRuntimeModelCatalogFixture,
  setupRuntimeModelCatalogFixture,
} from "@/test-utils/runtime-model-catalog";
import { startAppServer } from "@/websocket/app-server";

setupRuntimeModelCatalogFixture();

test("applies cross-model and same-model reasoning presets through the app server", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "letta-terminal-model-"));
  const backend: Backend = new LocalBackend({
    storageDir,
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  const previousBackend = getBackend();
  const previousBaseUrl = process.env.LETTA_BASE_URL;
  process.env.LETTA_BASE_URL = "https://example.invalid";
  backend.listModels = async () => [];
  __testSetBackend(backend);
  clearAvailableModelsCache();
  let server: Awaited<ReturnType<typeof startAppServer>> | undefined;
  let client: LettaAgentClient | undefined;
  let store: TerminalSession | undefined;
  let reading: Promise<void> | undefined;
  try {
    const agent = await backend.createAgent({
      name: "Model picker",
      model: "openai/gpt-5.4",
    });
    server = await startAppServer({
      listen: "ws://127.0.0.1:0",
      startProcessServices: false,
    });
    client = new LettaAgentClient({
      backend: "remote",
      url: server.controlUrl,
    });
    const connection = client;
    store = new TerminalSession(
      (canUseTool) => connection.resumeSession(agent.id, { canUseTool }),
      connection,
    );
    reading = store.connect();
    await waitFor(
      () => store?.snapshot().status === "online",
      "Terminal did not connect",
    );
    expect(store.snapshot()).toMatchObject({
      status: "online",
      model: "openai/gpt-5.4",
    });

    await store.send("/model");
    await waitFor(
      () => store?.snapshot().picker?.models !== undefined,
      "App-server model catalog did not finish loading",
    );
    store.closePicker();
    installRuntimeModelCatalogFixture();
    for (const effort of ["low", "high"]) {
      const id = effort === "low" ? "sonnet-4.6-low" : "sonnet-4.6";
      const entry = models.find((model) => model.id === id);
      if (!entry) throw new Error(`Missing fixture preset ${id}`);
      await store.selectModel({ entry, handle: entry.handle });
      expect(await backend.retrieveAgent(agent.id)).toMatchObject({
        model: entry.handle,
        model_settings: { effort },
      });
      expect(store.modelDisplayName).toBe(entry.label);
      expect(store.snapshot()).toMatchObject({
        model: entry.handle,
        modelEntry: { id },
        commandOutput: expect.stringContaining(`reasoning effort: ${effort}`),
      });
    }

    const google = models.find((model) => model.id === "gemini-3.5-flash");
    if (!google) throw new Error("Missing Gemini fixture");
    const tiers = (["low", "medium", "high", "xhigh"] as const).map(
      (effort) => ({
        ...google,
        id: `gemini-test-${effort}`,
        updateArgs: { ...google.updateArgs, reasoning_effort: effort },
      }),
    );
    models.push(...tiers);
    await store.refreshModelPicker();
    for (const entry of tiers) {
      const effort = entry.updateArgs.reasoning_effort;
      await store.selectModel({ entry, handle: entry.handle });
      expect(await backend.retrieveAgent(agent.id)).toMatchObject({
        model: entry.handle,
        model_settings: {
          reasoning: { reasoning_effort: effort },
          thinking_config: { thinking_level: effort.toUpperCase() },
        },
      });
      const shown = effort === "xhigh" ? "max" : effort;
      expect(store.snapshot()).toMatchObject({
        modelEntry: { id: entry.id },
        modelEffort: effort,
        modelHasDistinctMaxTier: false,
        commandOutput: expect.stringContaining(`reasoning effort: ${shown}`),
      });
      expect(sessionDisplayEffort(store.snapshot())).toBe(shown);
    }
    const proxyHandle = "custom/example-model";
    backend.listModels = async () => [
      {
        handle: proxyHandle,
        model: "example-model",
        provider_category: "byok",
        provider_type: "openai",
        model_endpoint_type: "openai",
        model_endpoint: "https://proxy.example.com/v1",
        context_window: 64_000,
        max_context_window: 64_000,
        name: "Example Model",
      },
    ];
    await store.refreshModelPicker();
    await store.send("/model");
    await waitFor(
      () => store?.snapshot().picker?.models !== undefined,
      "Proxy model catalog did not finish loading",
    );
    const entries = store.snapshot().picker?.models ?? [];
    const proxy = entries.find((entry) => entry.handle === proxyHandle);
    if (!proxy) throw new Error("Missing proxy model");
    const high = sessionModelVariants(entries, {
      ...proxy,
      description: proxy.description ?? "",
      registryHandle: "openai/example-model",
    }).find((entry) => entry.updateArgs?.reasoning_effort === "high");
    if (!high) throw new Error("Missing proxy reasoning tier");
    await store.selectModel({ entry: high, handle: proxyHandle });
    expect(await backend.retrieveAgent(agent.id)).toMatchObject({
      model: `openai/${proxyHandle}`,
      model_settings: { reasoning: { reasoning_effort: "high" } },
    });
  } finally {
    store?.close();
    await reading;
    await client?.close();
    await server?.close();
    if (previousBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
    else process.env.LETTA_BASE_URL = previousBaseUrl;
    __testSetBackend(previousBackend);
    clearAvailableModelsCache();
    __testResetRemoteModelCatalog();
    await rm(storageDir, { recursive: true, force: true });
  }
}, 30_000);
