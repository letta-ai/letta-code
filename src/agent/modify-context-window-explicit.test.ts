import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Backend } from "@/backend";
import { __testSetBackend } from "@/backend/backend";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import {
  deriveToolsetFromModel,
  prepareToolExecutionContextForScope,
} from "@/tools/toolset";
import {
  clearAvailableModelsCache,
  getAvailableModelHandles,
} from "./available-models";
import { preservableContextWindow } from "./model";
import { updateAgentLLMConfig, updateConversationLLMConfig } from "./modify";
import { prepareResumedAgentModel } from "./resumed-agent-model";

type UpdateCall = { id: string; body: Record<string, unknown> };

function makeBackend(opts?: {
  localModelCatalog?: boolean;
  listedModels?: Array<Record<string, unknown>>;
  currentContextWindow?: number;
  agentInheritedContextWindow?: number;
}) {
  const calls = {
    updateAgent: [] as UpdateCall[],
    updateConversation: [] as UpdateCall[],
  };
  const agentContextWindow =
    opts?.agentInheritedContextWindow ?? opts?.currentContextWindow;
  const backend = {
    capabilities: { localModelCatalog: opts?.localModelCatalog ?? false },
    listModels: async () =>
      opts?.listedModels ?? [
        {
          handle: "openai/gpt-5.6-sol",
          max_context_window: 350000,
          provider_type: "openai",
        },
      ],
    updateAgent: async (id: string, body: Record<string, unknown>) => {
      calls.updateAgent.push({ id, body });
      return {};
    },
    updateConversation: async (id: string, body: Record<string, unknown>) => {
      calls.updateConversation.push({ id, body });
      return {};
    },
    retrieveAgent: async () => ({
      id: "agent-1",
      ...calls.updateAgent.at(-1)?.body,
      llm_config:
        agentContextWindow !== undefined
          ? { context_window: agentContextWindow }
          : {},
    }),
    retrieveConversation: async () => ({
      id: "conv-1",
      agent_id: "agent-1",
      context_window_limit:
        opts?.agentInheritedContextWindow !== undefined
          ? null
          : (opts?.currentContextWindow ?? null),
    }),
  } as unknown as Backend;
  return { backend, calls };
}

function useBackend(opts?: Parameters<typeof makeBackend>[0]) {
  const { backend, calls } = makeBackend(opts);
  __testSetBackend(backend);
  clearAvailableModelsCache();
  return calls;
}

let currentCalls: ReturnType<typeof makeBackend>["calls"];

setupRuntimeModelCatalogFixture();
beforeEach(() => {
  currentCalls = useBackend();
});

afterEach(() => {
  __testSetBackend(null);
  clearAvailableModelsCache();
});

describe("model updates always send an explicit context_window_limit", () => {
  test("agent update without updateArgs.context_window derives it from the models API", async () => {
    await updateAgentLLMConfig("agent-1", "openai/gpt-5.6-sol", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateAgent).toHaveLength(1);
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBe(350000);
  });

  test("agent update honors an explicit updateArgs.context_window (preset)", async () => {
    await updateAgentLLMConfig("agent-1", "openai/gpt-5.6-sol", {
      reasoning_effort: "high",
      context_window: 1050000,
    });
    expect(currentCalls.updateAgent).toHaveLength(1);
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBe(
      1050000,
    );
  });

  test("contextWindowOverride wins over preset and catalog", async () => {
    await updateAgentLLMConfig(
      "agent-1",
      "openai/gpt-5.6-sol",
      { reasoning_effort: "high", context_window: 350000 },
      { contextWindowOverride: 1050000 },
    );
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBe(
      1050000,
    );
  });

  test("conversation update without updateArgs.context_window derives it from the models API", async () => {
    await updateConversationLLMConfig("conv-1", "openai/gpt-5.6-sol", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateConversation).toHaveLength(1);
    expect(currentCalls.updateConversation[0]?.body.context_window_limit).toBe(
      350000,
    );
  });

  test("conversation update honors contextWindowOverride", async () => {
    await updateConversationLLMConfig(
      "conv-1",
      "openai/gpt-5.6-sol",
      { reasoning_effort: "high", context_window: 350000 },
      { contextWindowOverride: 1050000 },
    );
    expect(currentCalls.updateConversation[0]?.body.context_window_limit).toBe(
      1050000,
    );
  });

  test("known handle absent from the models API falls back to the registry preset", async () => {
    currentCalls = useBackend({ listedModels: [] });
    await updateAgentLLMConfig("agent-1", "openai/gpt-5.6-sol", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBeNumber();
  });

  test("uncatalogued custom handle re-sends the current server value instead of omitting", async () => {
    currentCalls = useBackend({
      listedModels: [],
      currentContextWindow: 200000,
    });
    await updateAgentLLMConfig("agent-1", "custom-provider/my-model", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBe(200000);

    await updateConversationLLMConfig("conv-1", "custom-provider/my-model", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateConversation[0]?.body.context_window_limit).toBe(
      200000,
    );
  });

  test("conversation inheriting its window from the agent walks up to the agent value", async () => {
    currentCalls = useBackend({
      listedModels: [],
      agentInheritedContextWindow: 200000,
    });
    await updateConversationLLMConfig("conv-1", "custom-provider/my-model", {
      reasoning_effort: "high",
    });
    expect(currentCalls.updateConversation[0]?.body.context_window_limit).toBe(
      200000,
    );
  });
});

describe("hosted model settings and resumed toolsets", () => {
  test.each([
    ["meta/muse-spark-1.3", "openrouter", "default"],
    ["deepseek/deepseek-v4-pro", "openrouter", "default"],
    ["custom/muse-spark", "sglang", "default"],
    ["openai/gpt-5.6-sol", "openai", "codex"],
    ["custom/gpt-5.6-sol", "openai", "codex"],
  ] as const)(
    "%s persists %s and resumes with %s tools",
    async (handle, provider, toolset) => {
      currentCalls = useBackend({
        listedModels: [{ handle, provider_type: provider }],
      });
      const agent = await updateAgentLLMConfig(
        "agent-1",
        handle,
        { reasoning_effort: "high" },
        { contextWindowOverride: 200000 },
      );
      expect(currentCalls.updateAgent[0]?.body).toMatchObject({
        model: handle,
        model_settings: {
          provider_type: provider,
          reasoning: { reasoning_effort: "high" },
        },
      });

      clearAvailableModelsCache();
      const resumed = await prepareResumedAgentModel({
        agent,
        createsConversation: false,
        localModelCatalog: false,
      });
      const prepared = await prepareToolExecutionContextForScope({
        agentId: resumed.agent.id,
        cachedAgent: resumed.agent,
      });

      expect(prepared.toolset).toBe(toolset);
    },
  );

  test.each([
    ["openai/gpt-4o", "codex"],
    ["meta/muse-spark-1.3", "default"],
    ["deepseek/deepseek-v4-pro", "default"],
  ] as const)(
    "%s selects %s tools through an OpenAI-compatible proxy",
    async (handle, toolset) => {
      useBackend({
        listedModels: [
          {
            handle,
            provider_type: "openai",
            provider_category: "byok",
            model_endpoint: "https://example.openai.azure.com/openai/v1",
          },
        ],
      });
      expect(
        deriveToolsetFromModel(handle, "openai", {
          openAICompatibleProxy: true,
        }),
      ).toBe(toolset);

      await getAvailableModelHandles();
      expect(deriveToolsetFromModel(handle, "openai")).toBe(toolset);
    },
  );

  test("resumes a legacy Muse agent with default tools", async () => {
    const handle = "meta/muse-spark-1.3";
    const { backend, calls } = makeBackend({
      listedModels: [{ handle, provider_type: "openrouter" }],
    });
    __testSetBackend(backend);
    calls.updateAgent.push({
      id: "agent-1",
      body: { model: handle, model_settings: { provider_type: "openai" } },
    });

    const prepared = await prepareToolExecutionContextForScope({
      agentId: "agent-1",
    });

    expect(prepared.toolset).toBe("default");
  });
});

describe("local backends (localModelCatalog)", () => {
  test("contextWindowOverride is honored even when the local catalog owns token limits", async () => {
    currentCalls = useBackend({ localModelCatalog: true, listedModels: [] });
    await updateAgentLLMConfig(
      "agent-1",
      "openrouter/some/model",
      { reasoning_effort: "high", context_window: 350000 },
      { contextWindowOverride: 123456 },
    );
    expect(currentCalls.updateAgent[0]?.body.context_window_limit).toBe(123456);
  });

  test("without an override, local backends omit the field (no clamp exists locally)", async () => {
    currentCalls = useBackend({ localModelCatalog: true, listedModels: [] });
    await updateAgentLLMConfig("agent-1", "openrouter/some/model", {
      reasoning_effort: "high",
      context_window: 350000,
    });
    expect(
      currentCalls.updateAgent[0]?.body.context_window_limit,
    ).toBeUndefined();
  });
});

describe("preservableContextWindow (server-clamp poison filter)", () => {
  test("preserves normal custom values", () => {
    expect(preservableContextWindow(272000, "openai/gpt-5.6-sol")).toBe(272000);
    expect(preservableContextWindow(1050000, "openai/gpt-5.6-sol")).toBe(
      1050000,
    );
  });

  test("rejects a 128k value that matches no preset for the handle (poison)", () => {
    expect(
      preservableContextWindow(128000, "openai/gpt-5.6-sol"),
    ).toBeUndefined();
    expect(
      preservableContextWindow(128000, "anthropic/claude-opus-4-8"),
    ).toBeUndefined();
  });

  test("keeps 128k for models whose registry presets legitimately use it", () => {
    expect(
      preservableContextWindow(128000, "chatgpt-plus-pro/gpt-5.3-codex-spark"),
    ).toBe(128000);
  });

  test("rejects non-positive and missing values", () => {
    expect(preservableContextWindow(0, "openai/gpt-5.6-sol")).toBeUndefined();
    expect(
      preservableContextWindow(null, "openai/gpt-5.6-sol"),
    ).toBeUndefined();
    expect(
      preservableContextWindow(undefined, "openai/gpt-5.6-sol"),
    ).toBeUndefined();
  });
});
