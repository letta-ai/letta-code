import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { resolveCatalogModel } from "@/agent/model-catalog";
import { __testResetRemoteModelCatalog } from "@/agent/remote-model-catalog";
import { __testSetBackend } from "@/backend";
import {
  type BackendMode,
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { settingsManager } from "@/settings-manager";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { runModelSubcommand } from "./model";

const agentId = "agent-model-cli";
const handle = "custom/example-model";
const proxyEndpoint = "https://proxy.example.com/v1";
let priorMode: BackendMode;

setupRuntimeModelCatalogFixture();

beforeEach(() => {
  __testResetRemoteModelCatalog();
  clearAvailableModelsCache();
  priorMode = resolveBackendMode();
  setConfiguredBackendMode("local");
});

afterEach(() => {
  __testResetRemoteModelCatalog();
  clearAvailableModelsCache();
  setConfiguredBackendMode(priorMode);
  __testSetBackend(null);
});

function installBackend(
  endpoint: string,
  capabilities?: { supported_efforts: string[] },
) {
  const backend = new FakeHeadlessBackend(agentId);
  const row = {
    handle,
    model: "example-model",
    name: "Example Model",
    provider_category: "byok",
    provider_type: "openai",
    model_endpoint_type: "openai",
    context_window: 64000,
    model_endpoint: endpoint,
    max_context_window: 64000,
    ...(capabilities ? { reasoning_capabilities: capabilities } : {}),
  } as const;
  spyOn(backend, "listModels").mockResolvedValue([row]);
  __testSetBackend(backend);
  return backend;
}

async function run(...args: string[]) {
  const initialize = spyOn(settingsManager, "initialize").mockResolvedValue();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const output: string[] = [];
  const write = spyOn(process.stdout, "write").mockImplementation(
    (
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ) => {
      output.push(String(chunk));
      const done =
        typeof encodingOrCallback === "function"
          ? encodingOrCallback
          : callback;
      done?.();
      return true;
    },
  );
  try {
    const code = await runModelSubcommand(args);
    return {
      code,
      stderr: errors.mock.calls.flat().join("\n"),
      output: output.join(""),
    };
  } finally {
    write.mockRestore();
    errors.mockRestore();
    initialize.mockRestore();
  }
}

function setReasoning() {
  return run("set", handle, "--reasoning", "high", "--agent", agentId);
}

test("sets reasoning for a runtime catalog proxy with absent capabilities", async () => {
  const backend = installBackend(proxyEndpoint);
  const result = await setReasoning();

  expect(resolveCatalogModel(handle)?.handle).toBe(handle);
  expect(result.code, result.stderr).toBe(0);
  expect(await backend.retrieveAgent(agentId)).toMatchObject({
    llm_config: { model: handle },
    model_settings: { reasoning: { reasoning_effort: "high" } },
  });

  const list = await run("list");
  expect(list.code, list.stderr).toBe(0);
  expect(JSON.parse(list.output)).toMatchObject([
    { handle, reasoning_levels: [] },
  ]);
});

test.each([
  [
    "proxy with explicitly empty capabilities",
    proxyEndpoint,
    { supported_efforts: [] },
  ],
  ["non-proxy BYOK model", "https://api.openai.com/v1", undefined],
  [
    "proxy that advertises a different level",
    proxyEndpoint,
    { supported_efforts: ["low"] },
  ],
] as const)(
  "rejects unadvertised reasoning for a %s",
  async (_label, endpoint, capabilities) => {
    const backend = installBackend(
      endpoint,
      capabilities && {
        supported_efforts: [...capabilities.supported_efforts],
      },
    );
    const before = await backend.retrieveAgent(agentId);
    const result = await setReasoning();

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Unsupported reasoning level 'high'");
    expect(await backend.retrieveAgent(agentId)).toEqual(before);
  },
);
