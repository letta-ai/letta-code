import { afterEach, expect, mock, test } from "bun:test";
import { clearAvailableModelsCache } from "@/agent/available-models";
import { __testSetBackend, type Backend } from "@/backend";
import type { createEphemeralConversation } from "@/backend/api/ephemeral-conversations";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { setupRuntimeModelCatalogFixture } from "@/test-utils/runtime-model-catalog";
import { DISPATCH_CONVERSATION_TAG } from "@/utils/subagent-launch-marker";
import {
  createDetachedWorkerConversation,
  createDispatchConversation,
  createFreshWorkerConversation,
} from "./fresh-worker-conversation";

setupRuntimeModelCatalogFixture();
afterEach(() => {
  clearAvailableModelsCache();
  __testSetBackend(null);
});

test("API Dispatch requests an empty hidden conversation owned by the parent", async () => {
  const createConversation = mock<Backend["createConversation"]>(
    async () =>
      ({
        id: "conv-dispatch",
        agent_id: "agent-parent",
        hidden: true,
      }) as Awaited<ReturnType<Backend["createConversation"]>>,
  );
  expect(
    await createDispatchConversation(
      { createConversation },
      "agent-parent",
      null,
    ),
  ).toBe("conv-dispatch");
  expect(createConversation).toHaveBeenCalledWith(
    {
      agent_id: "agent-parent",
      hidden: true,
      tags: [DISPATCH_CONVERSATION_TAG],
    },
    { signal: undefined },
  );
});

test("API Letta worker creates a hidden detached conversation linked to the parent", async () => {
  const backend = new FakeHeadlessBackend();
  __testSetBackend(
    Object.assign(backend, {
      capabilities: { ...backend.capabilities, localModelCatalog: false },
    }),
  );
  const create = mock<typeof createEphemeralConversation>(async () => ({
    id: "conv-worker",
    agent_id: null,
    model: "anthropic/claude-sonnet-4-6",
    context_window_limit: null,
  }));
  const signal = new AbortController().signal;
  expect(
    await createDetachedWorkerConversation(
      {},
      {
        parentAgentId: "agent-parent",
        type: "general-purpose",
        model: "sonnet-4.6",
        reasoningEffort: "xhigh",
        parentModelLimits: {
          model: "anthropic/claude-sonnet-4-6",
          contextWindowLimit: 61_000,
          maxOutputTokens: 4_096,
        },
        systemPromptOverride: "Work independently.",
        actingUserId: "user-actor",
        signal,
      },
      create,
    ),
  ).toBe("conv-worker");
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      parent_agent_id: "agent-parent",
      is_subagent: true,
      hidden: true,
      model: "anthropic/claude-sonnet-4-6",
      context_window_limit: 61_000,
      model_settings: expect.objectContaining({
        max_output_tokens: 4_096,
        provider_type: "anthropic",
        effort: "max",
      }),
    }),
    { signal, actingUserId: "user-actor" },
  );
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("memory_blocks");
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("agent_id");
});

test("fresh workers leave an inherited model to the server", async () => {
  const createConversation = mock(async (_body: object) => ({
    id: "conv-dispatch",
    agent_id: "agent-parent",
  }));
  const createEphemeralConversation = mock(async (_body: object) => ({
    id: "conv-worker",
    agent_id: null,
  }));
  const backend = {
    capabilities: { localModelCatalog: false },
    createConversation,
    createEphemeralConversation,
  } as unknown as Backend;
  const options = {
    parentAgentId: "agent-parent",
    type: "general-purpose",
    model: "inherit",
    systemPromptOverride: "Work independently.",
  };
  await createFreshWorkerConversation(backend, options);
  await createFreshWorkerConversation(backend, { ...options, dispatch: true });
  expect(createEphemeralConversation.mock.calls[0]?.[0]).toEqual({
    model: "inherit",
    system: "Work independently.",
    parent_agent_id: "agent-parent",
    is_subagent: true,
    hidden: true,
  });
  expect(createConversation.mock.calls[0]?.[0]).not.toHaveProperty("model");
});
