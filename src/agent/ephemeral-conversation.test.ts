import { expect, test } from "bun:test";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { buildEphemeralConversationCreateBody } from "./ephemeral-conversation";
import { SUBAGENT_REASONING_EFFORT_ENV } from "./subagents/reasoning-effort";

setupRuntimeModelCatalogFixture();

test("merges explicit reasoning effort into the ephemeral model preset", async () => {
  const body = await buildEphemeralConversationCreateBody(
    {
      model: "sonnet-4.6",
      reasoningEffort: "xhigh",
      systemPromptCustom: "Inspect the fixtures.",
    },
    { [SUBAGENT_REASONING_EFFORT_ENV]: "low" },
  );
  expect(body).toMatchObject({
    model: "anthropic/claude-sonnet-4-6",
    context_window_limit: 200000,
    model_settings: {
      provider_type: "anthropic",
      effort: "max",
      max_output_tokens: 128000,
      parallel_tool_calls: true,
    },
  });
  expect(body.model_settings).not.toHaveProperty("reasoning_effort");
});
