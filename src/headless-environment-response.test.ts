import { afterEach, describe, expect, test } from "bun:test";
import type { AgentRuntimeStatusSnapshot } from "@/backend/api/agents";
import { ApiRequestError } from "@/backend/api/request";
import {
  buildEnvironmentCreateMessageBody,
  waitForEnvironmentAssistantMessage,
} from "@/headless-environment-response";
import { toolFilter } from "@/tools/filter";

const runtimeStatusUnavailable =
  async (): Promise<AgentRuntimeStatusSnapshot> => {
    throw new ApiRequestError("Not Found", 404, "");
  };

function runtimeSnapshot(
  conversationId: string,
  state: "IDLE" | "PENDING_DELIVERY" | "ACTIVE" | "ACTIVE_UNATTRIBUTED",
  loopStatus: string | null = null,
): AgentRuntimeStatusSnapshot {
  return {
    agent_id: "agent-1",
    snapshot_at: 0,
    statuses: [
      {
        conversation_id: conversationId,
        state,
        loop_state: loopStatus === null ? null : { status: loopStatus },
        active_run_ids: [],
        last_activity_at: 0,
      },
    ],
  };
}

function assistantMessage(
  id: string,
  text: string,
  runId: string,
  sequenceId: number,
) {
  return {
    id,
    message_type: "assistant_message",
    date: "2026-07-07T12:00:00.000Z",
    content: [{ type: "text", text }],
    run_id: runId,
    seq_id: sequenceId,
  };
}

function userMessage(
  id: string,
  otid: string,
  runId: string,
  sequenceId: number,
  content = "Run the requested command",
) {
  return {
    id,
    message_type: "user_message",
    date: "2026-07-07T12:00:00.000Z",
    content,
    otid,
    run_id: runId,
    seq_id: sequenceId,
  };
}

describe("headless environment-routed responses", () => {
  test("follows the submitted input across continuation runs", async () => {
    let messageCalls = 0;
    const retrievedRunIds: string[] = [];

    const backend = {
      async retrieveRun(runId: string) {
        retrievedRunIds.push(runId);
        return {
          id: runId,
          status: "completed",
          stop_reason:
            runId === "run-requested" ? "requires_approval" : "end_turn",
        };
      },
      async listConversationMessages() {
        messageCalls += 1;
        if (messageCalls === 1) {
          return [
            assistantMessage(
              "msg-unrelated",
              "paused. the uncommitted fix only changes the test.",
              "run-unrelated",
              10,
            ),
          ];
        }
        if (messageCalls === 2) {
          return [
            assistantMessage(
              "msg-unrelated",
              "paused. the uncommitted fix only changes the test.",
              "run-unrelated",
              10,
            ),
            assistantMessage(
              "msg-initial",
              "Let me gather the concrete details.",
              "run-requested",
              12,
            ),
            userMessage("msg-user", "otid-requested", "run-requested", 11),
          ];
        }
        return [
          assistantMessage(
            "msg-next-turn",
            "This belongs to the next user message.",
            "run-next-turn",
            18,
          ),
          userMessage("msg-next-user", "otid-next", "run-next-turn", 17),
          assistantMessage(
            "msg-final",
            "Here's my concrete execution environment.",
            "run-continuation",
            15,
          ),
          assistantMessage(
            "msg-initial",
            "Let me gather the concrete details.",
            "run-requested",
            12,
          ),
          userMessage("msg-user", "otid-requested", "run-requested", 11),
          assistantMessage(
            "msg-unrelated",
            "paused. the uncommitted fix only changes the test.",
            "run-unrelated",
            10,
          ),
        ];
      },
      async listAgentMessages() {
        throw new Error("default conversation path should not be used");
      },
    };

    const result = await waitForEnvironmentAssistantMessage({
      backend: backend as never,
      agentId: "agent-env",
      conversationId: "conv-env",
      otid: "otid-requested",
      pollIntervalMs: 0,
      maxWaitMs: 1_000,
      deps: { getAgentRuntimeStatus: runtimeStatusUnavailable },
    });

    expect(result).toEqual({
      text: "Here's my concrete execution environment.",
      stopReason: "end_turn",
    });
    expect(messageCalls).toBe(3);
    expect(retrievedRunIds).toEqual(["run-requested", "run-continuation"]);
  });

  test("ignores task notifications while following the submitted turn", async () => {
    const retrievedRunIds: string[] = [];
    const backend = {
      async retrieveRun(runId: string) {
        retrievedRunIds.push(runId);
        return {
          id: runId,
          status: "completed",
          stop_reason:
            runId === "run-requested" ? "requires_approval" : "end_turn",
        };
      },
      async listConversationMessages() {
        return [
          assistantMessage(
            "msg-final",
            "The background task completed successfully.",
            "run-final",
            15,
          ),
          userMessage(
            "msg-task-notification",
            "otid-task-notification",
            "run-task-notification",
            13,
            "<task-notification>background command completed</task-notification>",
          ),
          assistantMessage(
            "msg-initial",
            "Waiting for the background task.",
            "run-requested",
            12,
          ),
          userMessage("msg-user", "otid-requested", "run-requested", 11),
        ];
      },
      async listAgentMessages() {
        throw new Error("default conversation path should not be used");
      },
    };

    const result = await waitForEnvironmentAssistantMessage({
      backend: backend as never,
      agentId: "agent-env",
      conversationId: "conv-env",
      otid: "otid-requested",
      pollIntervalMs: 0,
      maxWaitMs: 1_000,
      deps: { getAgentRuntimeStatus: runtimeStatusUnavailable },
    });

    expect(result).toEqual({
      text: "The background task completed successfully.",
      stopReason: "end_turn",
    });
    expect(retrievedRunIds).toEqual(["run-final"]);
  });
});

describe("buildEnvironmentCreateMessageBody", () => {
  afterEach(() => {
    toolFilter.reset();
  });

  test("includes client_tool_allowlist when a tool filter is set", () => {
    toolFilter.setEnabledTools("Read,Grep");

    const body = buildEnvironmentCreateMessageBody({
      agentId: "agent-1",
      conversationId: "conv-1",
      content: [{ type: "text", text: "hello" }],
      otid: "otid-1",
    });

    expect(body.client_tool_allowlist).toEqual(["Read", "Grep"]);
    expect(body.agentId).toBe("agent-1");
    expect(body.conversationId).toBe("conv-1");
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.otid).toBe("otid-1");
  });

  test("sends an empty allowlist when the filter allows no tools", () => {
    toolFilter.setEnabledTools("");

    const body = buildEnvironmentCreateMessageBody({
      agentId: "agent-1",
      conversationId: "conv-1",
      content: [{ type: "text", text: "hello" }],
      otid: "otid-1",
    });

    expect(body.client_tool_allowlist).toEqual([]);
  });
});

function toolMessage(id: string, runId: string, sequenceId: number) {
  return {
    id,
    message_type: "tool_call_message",
    date: "2026-07-07T12:00:00.000Z",
    run_id: runId,
    seq_id: sequenceId,
  };
}

function makeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += Math.max(ms, 1);
    },
  };
}

describe("environment turn liveness", () => {
  const baseMessages = [
    userMessage("msg-user", "otid-1", "run-1", 10),
    toolMessage("msg-tool", "run-1", 11),
  ];

  test("fails at the absolute ceiling even while the run stays alive", async () => {
    const clock = makeClock();
    const backend = {
      async retrieveRun(runId: string) {
        return { id: runId, status: "running", stop_reason: null };
      },
      async listConversationMessages() {
        return baseMessages;
      },
    };

    await expect(
      waitForEnvironmentAssistantMessage({
        backend: backend as never,
        agentId: "agent-1",
        conversationId: "conv-1",
        otid: "otid-1",
        pollIntervalMs: 1_000,
        maxWaitMs: 2 * 60_000,
        deps: { ...clock, getAgentRuntimeStatus: runtimeStatusUnavailable },
      }),
    ).rejects.toThrow(/did not complete within 120000ms/);
  });
});

describe("runtime-status wait mode", () => {
  const baseMessages = [
    userMessage("msg-user", "otid-1", "run-1", 10),
    toolMessage("msg-tool", "run-1", 11),
  ];

  test("returns when the owner reports WAITING_ON_INPUT even while unrelated work holds the record ACTIVE", async () => {
    const clock = makeClock();
    const backend = {
      async retrieveRun(runId: string) {
        return { id: runId, status: "completed", stop_reason: "end_turn" };
      },
      async listConversationMessages() {
        return [
          ...baseMessages,
          assistantMessage("msg-final", "reply landed", "run-1", 12),
        ];
      },
    };

    const result = await waitForEnvironmentAssistantMessage({
      backend: backend as never,
      agentId: "agent-1",
      conversationId: "conv-1",
      otid: "otid-1",
      pollIntervalMs: 1_000,
      deps: {
        ...clock,
        getAgentRuntimeStatus: async () =>
          runtimeSnapshot("conv-1", "ACTIVE", "WAITING_ON_INPUT"),
      },
    });

    expect(result.text).toBe("reply landed");
    expect(clock.now()).toBeLessThan(10_000);
  });
});
