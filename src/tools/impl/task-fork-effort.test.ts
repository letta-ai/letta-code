import { expect, spyOn, test } from "bun:test";
import { type Backend, getBackend } from "@/backend";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { agent as launchAgent } from "./subagent-tools";

test("Agent with fork_context applies explicit effort to the fork before launch", async () => {
  await settingsManager.initialize();
  const backend = getBackend();
  const parentId = "agent-parent";
  const sourceId = "conv-parent";
  const childId = "conv-fork";
  const events: string[] = [];
  const agent = spyOn(backend, "retrieveAgent").mockResolvedValue({
    id: parentId,
    model: "openai/gpt-5.4",
  } as Awaited<ReturnType<Backend["retrieveAgent"]>>);
  const conversation = spyOn(
    backend,
    "retrieveConversation",
  ).mockImplementation(
    async (id) =>
      ({
        id,
        agent_id: parentId,
        model: "openai/gpt-5.4",
        model_settings: {
          provider_type: "openai",
          reasoning: { reasoning_effort: "medium" },
        },
      }) as Awaited<ReturnType<Backend["retrieveConversation"]>>,
  );
  const fork = spyOn(backend, "forkConversation").mockImplementation(
    async (id) => {
      events.push(`fork:${id}`);
      return { id: childId } as Awaited<
        ReturnType<Backend["forkConversation"]>
      >;
    },
  );
  const update = spyOn(backend, "updateConversation").mockImplementation(
    async (id) => {
      events.push(`update:${id}`);
      throw new Error("backend rejected effort");
    },
  );
  const remove = spyOn(backend, "deleteConversation").mockResolvedValue(
    undefined,
  );
  try {
    const result = await runWithRuntimeContext(
      { agentId: parentId, conversationId: sourceId },
      () =>
        launchAgent({
          description: "Check effort in the fork",
          prompt: "Inspect the configuration.",
          fork_context: true,
          reasoning_effort: "high",
          signal: AbortSignal.timeout(2_000),
        }),
    );

    expect(fork).toHaveBeenCalledWith(
      sourceId,
      expect.objectContaining({ hidden: true }),
    );
    expect(fork.mock.calls[0]?.[1]).not.toHaveProperty("tags");
    expect(events).toEqual([`fork:${sourceId}`, `update:${childId}`]);
    expect(update).toHaveBeenCalledWith(childId, {
      model_settings: {
        provider_type: "openai",
        reasoning: { reasoning_effort: "high" },
      },
    });
    expect(remove).toHaveBeenCalledWith(childId);
    expect(result).toEqual({
      status: "error",
      content:
        "Error: Failed to fork parent conversation: backend rejected effort",
    });
  } finally {
    agent.mockRestore();
    conversation.mockRestore();
    fork.mockRestore();
    update.mockRestore();
    remove.mockRestore();
  }
});
