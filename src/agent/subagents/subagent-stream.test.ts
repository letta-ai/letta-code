import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearSubagentsByIds,
  generateSubagentId,
  getSubagentByToolCallId,
  registerSubagent,
} from "@/agent/subagent-state";
import {
  closeTaskProgressLog,
  openTaskProgressLog,
} from "@/tools/impl/task-transcript";
import {
  type ExecutionState,
  flushPendingProgressText,
  hasSuccessfulToolCall,
  looksLikeTruncatedStreamJson,
  parseResultFromStdout,
  processStreamEvent,
} from "./subagent-stream";

const initLine = JSON.stringify({
  type: "system",
  subtype: "init",
  agent_id: "agent-1",
});
const resultLine = JSON.stringify({
  type: "result",
  result: "done",
  is_error: false,
});

function createState(parentAgentId?: string): ExecutionState {
  return {
    parentAgentId,
    agentId: null,
    conversationId: null,
    finalResult: null,
    finalError: null,
    enqueueReceipt: null,
    resultStats: null,
    displayedToolCalls: new Set(),
    toolCallStatuses: new Map(),
  };
}

function processEvent(
  state: ExecutionState,
  event: Record<string, unknown>,
): void {
  processStreamEvent(JSON.stringify(event), state, "subagent-1");
}

describe("ephemeral conversation init", () => {
  test.each([
    {
      type: "explore",
      parentAgentId: "agent-parent",
      identity: {},
      label: "subagent with a parent",
    },
    {
      type: "reflection",
      parentAgentId: "agent-parent",
      identity: { agent_id: null },
      label: "reflection with a parent",
    },
    {
      type: "explore",
      parentAgentId: undefined,
      identity: { agent_id: null },
      label: "subagent without a parent",
    },
  ])(
    "records the conversation for a $label",
    ({ type, parentAgentId, identity }) => {
      const id = generateSubagentId();
      registerSubagent(id, type, "Run a task", id, true, true, {
        agentId: parentAgentId,
      });
      try {
        const state = createState(parentAgentId);
        processStreamEvent(
          JSON.stringify({
            type: "system",
            subtype: "init",
            ...identity,
            conversation_id: "conv-child",
          }),
          state,
          id,
        );

        const subagent = getSubagentByToolCallId(id);
        expect(state.agentId).toBeNull();
        expect(subagent?.agentId).toBeNull();
        expect(subagent?.conversationId).toBe("conv-child");
        if (parentAgentId) {
          const url = new URL(subagent?.agentURL ?? "");
          expect(url.pathname).toBe(`/chat/${parentAgentId}`);
          expect(url.searchParams.get("conversation")).toBe("conv-child");
        } else {
          expect(subagent?.agentURL).toBeNull();
        }
      } finally {
        clearSubagentsByIds([id]);
      }
    },
  );
});

describe("hasSuccessfulToolCall", () => {
  test("rejects a final report after every tool call failed", () => {
    const state = createState();
    processEvent(state, {
      type: "message",
      message_type: "tool_call_message",
      tool_call: { tool_call_id: "call-1", name: "Bash", arguments: "{}" },
    });
    processEvent(state, {
      type: "message",
      message_type: "tool_return_message",
      tool_call_id: "call-1",
      status: "error",
      tool_return: "EPERM",
    });
    processEvent(state, {
      type: "result",
      result: "I could not inspect the memory.",
      is_error: false,
    });

    expect(state.finalError).toBeNull();
    expect(hasSuccessfulToolCall(state)).toBe(false);
  });

  test("accepts a run with a successful tool", () => {
    const state = createState();
    processEvent(state, {
      type: "message",
      message_type: "tool_call_message",
      tool_calls: [
        { tool_call_id: "call-1", name: "Bash", arguments: "{}" },
        { tool_call_id: "call-2", name: "Edit", arguments: "{}" },
      ],
    });
    processEvent(state, {
      type: "message",
      message_type: "tool_return_message",
      tool_returns: [
        { tool_call_id: "call-1", status: "error", tool_return: "EPERM" },
        { tool_call_id: "call-2", status: "success", tool_return: "ok" },
      ],
    });

    expect(hasSuccessfulToolCall(state)).toBe(true);
  });

  test("rejects a final report with no tool calls", () => {
    expect(hasSuccessfulToolCall(createState())).toBe(false);
  });
});

describe("looksLikeTruncatedStreamJson", () => {
  test("detects a result envelope cut mid-line", () => {
    const truncated = `${initLine}\n${resultLine.slice(0, resultLine.length - 25)}`;
    expect(looksLikeTruncatedStreamJson(truncated)).toBe(true);
  });

  test("detects a partial line even when it is the only output", () => {
    expect(looksLikeTruncatedStreamJson('{"type":"result","resu')).toBe(true);
  });

  test("does not flag a complete stream ending in a result envelope", () => {
    expect(looksLikeTruncatedStreamJson(`${initLine}\n${resultLine}\n`)).toBe(
      false,
    );
  });

  test("does not flag complete-but-unexpected JSON output", () => {
    expect(looksLikeTruncatedStreamJson(`${initLine}\n`)).toBe(false);
  });

  test("does not flag a complete non-JSON line", () => {
    expect(looksLikeTruncatedStreamJson(`${initLine}\nplain-text-log\n`)).toBe(
      false,
    );
  });

  test("does not flag empty output", () => {
    expect(looksLikeTruncatedStreamJson("")).toBe(false);
    expect(looksLikeTruncatedStreamJson("\n\n")).toBe(false);
  });

  test("handles CRLF line endings", () => {
    const truncated = `${initLine}\r\n${resultLine.slice(0, 10)}`;
    expect(looksLikeTruncatedStreamJson(truncated)).toBe(true);
    expect(
      looksLikeTruncatedStreamJson(`${initLine}\r\n${resultLine}\r\n`),
    ).toBe(false);
  });
});

function freshState(): ExecutionState {
  return {
    agentId: null,
    conversationId: null,
    finalResult: null,
    finalError: null,
    enqueueReceipt: null,
    resultStats: null,
    displayedToolCalls: new Set(),
    toolCallStatuses: new Map(),
  };
}

describe("result envelope parsing", () => {
  test("reads the error text of a Cloud-routed failure from `error`, not `result`", () => {
    const state = freshState();
    processStreamEvent(
      JSON.stringify({
        type: "result",
        subtype: "error",
        is_error: true,
        result: null,
        error: "Listener connection closed; execution may still be running.",
      }),
      state,
      "sub-1",
    );
    expect(state.finalError).toBe(
      "Listener connection closed; execution may still be running.",
    );
    const parsed = parseResultFromStdout(
      JSON.stringify({
        type: "result",
        is_error: true,
        result: null,
        error: "boom",
      }),
      "agent-1",
    );
    expect(parsed.error).toBe("boom");
  });

  test("keeps reading local failures from `result`", () => {
    const state = freshState();
    processStreamEvent(
      JSON.stringify({ type: "result", is_error: true, result: "local boom" }),
      state,
      "sub-1",
    );
    expect(state.finalError).toBe("local boom");
  });

  test.each([
    { agent_id: "agent-1" },
    { agent_id: null, parent_agent_id: "agent-parent" },
  ])("captures the enqueue receipt from a queued envelope: %j", (identity) => {
    const state = freshState();
    processStreamEvent(
      JSON.stringify({
        type: "result",
        subtype: "queued",
        is_error: false,
        result: null,
        status: "queued",
        ...identity,
        conversation_id: "conv-1",
        client_message_id: "cm-1",
        super_run_id: "sr-1",
        workflow_id: "wf-1",
        environment: { type: "computer", name: "office-mac" },
      }),
      state,
      "sub-1",
    );
    expect(state.enqueueReceipt).toEqual({
      status: "queued",
      ...identity,
      conversation_id: "conv-1",
      client_message_id: "cm-1",
      super_run_id: "sr-1",
      workflow_id: "wf-1",
    });
    expect(state.finalError).toBeNull();
    expect(state.finalResult).toBeNull();
  });

  test.each(["user-a", null] as const)(
    "preserves queued receipt acting-user attribution: %s",
    (actingUserId) => {
      const state = freshState();
      processStreamEvent(
        JSON.stringify({
          type: "result",
          subtype: "queued",
          is_error: false,
          result: null,
          status: "queued",
          agent_id: "agent-1",
          conversation_id: "conv-1",
          client_message_id: "cm-1",
          super_run_id: "sr-1",
          workflow_id: "wf-1",
          acting_user_id: actingUserId,
        }),
        state,
        "sub-1",
      );
      expect(state.enqueueReceipt?.acting_user_id).toBe(actingUserId);
      expect(state.finalError).toBeNull();
    },
  );

  test("a queued envelope missing receipt fields is an error, not a silent success", () => {
    const state = freshState();
    processStreamEvent(
      JSON.stringify({ type: "result", subtype: "queued", result: null }),
      state,
      "sub-1",
    );
    expect(state.enqueueReceipt).toBeNull();
    expect(state.finalError).toContain("without a complete receipt");
  });
});

describe("task progress log", () => {
  test("writes each tool call and whole assistant message as it streams", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-stream-progress-"));
    const outputFile = join(dir, "task.log");
    openTaskProgressLog("subagent-1", outputFile, undefined, {
      now: () => new Date(0),
    });
    try {
      const state = createState();
      const text = (id: string, content: string) =>
        processEvent(state, {
          type: "message",
          message_type: "assistant_message",
          id,
          content,
        });
      text("m1", "Listing ");
      text("m1", "files.");
      processEvent(state, {
        type: "message",
        message_type: "reasoning_message",
        id: "r1",
        reasoning: "only in the event log",
      });
      processEvent(state, {
        type: "message",
        message_type: "tool_call_message",
        date: "2026-11-01T10:00:00.000Z",
        tool_call: {
          tool_call_id: "call-1",
          name: "Bash",
          arguments: '{"command":"ls"}',
        },
      });
      processEvent(state, {
        type: "message",
        message_type: "tool_return_message",
        date: "2026-11-01T10:00:01.000Z",
        tool_call_id: "call-1",
        status: "error",
        tool_return: "a.txt\nls: b: No such file",
      });
      text("m2", "Done.");
      flushPendingProgressText(state, "subagent-1");

      expect(readFileSync(outputFile, "utf8")).toBe(
        "[1970-01-01T00:00:00.000Z] text: Listing files.\n" +
          '[2026-11-01T10:00:00.000Z] tool: Bash {"command":"ls"}\n' +
          "[2026-11-01T10:00:01.000Z] result: Bash error, 25 B: ls: b: No such file\n" +
          "[1970-01-01T00:00:00.000Z] text: Done.\n",
      );
    } finally {
      closeTaskProgressLog("subagent-1");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
