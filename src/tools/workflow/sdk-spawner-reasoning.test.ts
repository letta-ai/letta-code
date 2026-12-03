import { afterEach, expect, test } from "bun:test";
import {
  clearAvailableModelsCache,
  getCachedModelProviderTypes,
} from "@/agent/available-models";
import { __testSetBackend, type Backend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { createSdkSpawner } from "./sdk-spawner";
import type { SdkClient } from "./types";

class WorkerModelBackend extends FakeHeadlessBackend {
  override async listModels(): ReturnType<Backend["listModels"]> {
    return [
      {
        handle: "custom-anthropic/claude-opus-5-5",
        provider_type: "anthropic",
      },
      { handle: "custom-bedrock/claude-sonnet-5-5", provider_type: "bedrock" },
      {
        handle: "custom-oauth/claude-opus-5-5",
        provider_type: "anthropic_oauth",
      },
      {
        handle: "custom-cortex/claude-opus-5-5",
        provider_type: "anthropic-cortex",
      },
    ] as Awaited<ReturnType<Backend["listModels"]>>;
  }
}

afterEach(() => {
  clearAvailableModelsCache();
  __testSetBackend(null);
});

const highReasoning = { reasoning: { reasoning_effort: "high" } };
const googleHighReasoning = {
  ...highReasoning,
  thinking_config: { thinking_level: "HIGH" },
};

function thinking(effort: string) {
  return { effort, thinking: { type: "enabled" } };
}

test.each([
  ["custom-anthropic/claude-opus-5-5", "max", "anthropic", thinking("max")],
  ["custom-bedrock/claude-sonnet-5-5", "xhigh", "bedrock", thinking("xhigh")],
  ["custom-oauth/claude-opus-5-5", "max", "anthropic", thinking("max")],
  ["custom-cortex/claude-opus-5-5", "max", "anthropic", thinking("max")],
  ["anthropic/claude-sonnet-5-5", "high", "anthropic", thinking("high")],
  ["lc-bedrock/claude-sonnet-5-5", "high", "bedrock", thinking("high")],
  ["lc-moonshot/kimi-k2.5", "high", "moonshot", { reasoning_effort: "high" }],
  ["lc-zai/glm-5.3", "high", "zai", { reasoning_effort: "high" }],
  ["lc-zai-coding/glm-5.3", "high", "zai_coding", { reasoning_effort: "high" }],
  ["lc-xai/grok-4", "high", "xai", highReasoning],
  ["openai/gpt-5.6-luna", "high", "openai", highReasoning],
  [
    "lc-openrouter/anthropic/claude-sonnet-5",
    "high",
    "openrouter",
    highReasoning,
  ],
  ["lc-gemini/gemini-2.5-pro", "high", "google_ai", googleHighReasoning],
  [
    "google_vertex/gemini-2.5-pro",
    "high",
    "google_vertex",
    googleHighReasoning,
  ],
])(
  "uses the SDK settings for %s at effort %s",
  async (model, effort, provider, effortSettings) => {
    clearAvailableModelsCache();
    __testSetBackend(new WorkerModelBackend());
    expect(getCachedModelProviderTypes()).toBeNull();

    const settings: unknown[] = [];
    const client: SdkClient = {
      query({ options }) {
        settings.push(options.modelSettings);
        return {
          conversationId: "conv-worker",
          agentId: null,
          async *[Symbol.asyncIterator]() {
            yield { type: "result", success: true, result: "done" };
          },
          async interrupt() {},
          close() {},
        };
      },
    };

    await createSdkSpawner(client, {
      parentAgentId: "agent-parent",
      model: "openai/gpt-5.6-luna",
      resolveModel: () => model,
      parentModelSettings: { temperature: 0.2, effort: "low" },
    })(
      { prompt: "Review", options: { model, effort }, callIndex: 0 },
      new AbortController().signal,
    );

    expect(settings).toEqual([
      {
        provider_type: provider,
        parallel_tool_calls: true,
        ...effortSettings,
      },
    ]);
  },
);
