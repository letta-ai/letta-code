import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { clearAllSubagents } from "@/agent/subagent-state";
import type { SubagentResult } from "@/agent/subagents";
import { persistNativeSessionOwner } from "@/tools/impl/native-session-owner";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createConversationRuntime } from "@/websocket/listener/runtime";
import {
  __resetSubagentControlDedupeForTests,
  handleSubagentMessageCommand,
  handleSubagentStopCommand,
} from "./subagent-control";

test("only the owning agent can message or stop an idle Cursor session after task eviction", async () => {
  const sessionId = randomUUID();
  const agent_id = `cursor_${sessionId}`;
  const owner = { agentId: "agent-cursor-owner", conversationId: "conv-owner" };
  persistNativeSessionOwner("cursor", sessionId, owner);
  try {
    expect(backgroundTasks.size).toBe(0);
    for (const caller of [owner.agentId, "agent-other"]) {
      const runtime = {
        agent_id: caller,
        conversation_id: owner.conversationId,
      };
      const parent = createConversationRuntime(
        createRuntime(),
        runtime.agent_id,
        runtime.conversation_id,
      );
      const base = { request_id: caller, agent_id, runtime };
      let completion: Promise<SubagentResult> | undefined;
      let sends = 0;
      const response = await handleSubagentMessageCommand(
        { ...base, type: "subagent_message", message: "Continue" },
        parent,
        {
          workerEnv: { resolveSecretEnv: async () => ({}) },
          sendCursor: async (options) => {
            sends++;
            expect(options).toMatchObject({
              sessionId,
              parentAgentId: owner.agentId,
              parentConversationId: owner.conversationId,
            });
            return {
              mode: "new_turn",
              completion: Promise.resolve({
                agentId: agent_id,
                success: true,
                report: "Done",
              }),
              interrupt: async () => {},
            };
          },
          track: (args) => {
            completion = args.completion;
            return {
              taskId: "task-followup",
              outputFile: "/tmp/followup",
              subagentId: "followup",
            };
          },
        },
      );
      const stopped = await handleSubagentStopCommand(
        { ...base, type: "subagent_stop" },
        parent,
      );
      if (caller === owner.agentId) {
        expect(response).toMatchObject({ success: true, delivery: "resumed" });
        expect(await completion).toMatchObject({
          success: true,
          report: "Done",
        });
        expect(sends).toBe(1);
        expect(stopped).toMatchObject({
          success: true,
          stopped: false,
          cleanup_confirmed: true,
        });
      } else {
        const denial = {
          success: false,
          error: "Subagent does not belong to this conversation",
        };
        expect(response).toMatchObject(denial);
        expect(stopped).toMatchObject(denial);
        expect(sends).toBe(0);
      }
    }
  } finally {
    clearAllSubagents();
    __resetSubagentControlDedupeForTests();
  }
});

test.each([
  ["cursor_not-a-uuid", "agent-cursor-owner"],
  [`cursor_${randomUUID()}`, "invalid/parent"],
])(
  "reports Cursor session %s missing for parent %s",
  async (agentId, parentId) => {
    const runtime = { agent_id: parentId, conversation_id: "conv-stop" };
    const parent = createConversationRuntime(
      createRuntime(),
      runtime.agent_id,
      runtime.conversation_id,
    );
    expect(
      await handleSubagentStopCommand(
        {
          type: "subagent_stop",
          request_id: "stop-invalid-cursor",
          agent_id: agentId,
          runtime,
        },
        parent,
      ),
    ).toMatchObject({
      success: false,
      error: `Subagent ${agentId} was not found on this computer`,
    });
  },
);
