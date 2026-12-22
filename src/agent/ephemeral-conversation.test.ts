import { afterEach, expect, test } from "bun:test";
import { buildEphemeralConversationCreateBody } from "@/agent/ephemeral-conversation";
import { models } from "@/agent/model-catalog";
import {
  type ForbiddenModelsCloud,
  installForbiddenModelsCloud,
} from "@/test-utils/forbidden-models-cloud";

let cloud: ForbiddenModelsCloud | null = null;

afterEach(async () => {
  await cloud?.restore();
  cloud = null;
});

test("explicit catalog ids and raw handles resolve on a cold start when GET /v1/models is forbidden", async () => {
  cloud = await installForbiddenModelsCloud();
  expect(models).toHaveLength(0);

  const haiku = await buildEphemeralConversationCreateBody(
    { model: "haiku", systemPromptCustom: "system" },
    {},
  );
  expect(haiku).toMatchObject({
    model: "anthropic/claude-haiku-4-5",
    context_window_limit: 180_000,
    model_settings: { max_output_tokens: 64_000 },
  });

  const noReasoning = await buildEphemeralConversationCreateBody(
    { model: "sonnet-5-no-reasoning", systemPromptCustom: "system" },
    {},
  );
  expect(noReasoning).toMatchObject({
    model: "anthropic/claude-sonnet-5",
    model_settings: { reasoning_effort: "none", enable_reasoner: false },
  });

  const rawHandle = await buildEphemeralConversationCreateBody(
    { model: "anthropic/claude-opus-4-8", systemPromptCustom: "system" },
    {},
  );
  expect(rawHandle).toMatchObject({
    model: "anthropic/claude-opus-4-8",
    context_window_limit: 200_000,
  });

  const uncataloged = await buildEphemeralConversationCreateBody(
    { model: "openai/gpt-4.1", systemPromptCustom: "system" },
    {},
  );
  expect(uncataloged.model).toBe("openai/gpt-4.1");
  expect(uncataloged.context_window_limit).toBeUndefined();

  expect(cloud.requests).toContain("/v1/models/catalog");
});
