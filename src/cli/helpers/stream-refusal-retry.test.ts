import { afterEach, describe, expect, mock, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { __testSetBackend, type Backend } from "@/backend";
import { createBuffers, toLines } from "@/cli/helpers/accumulator";
import { drainStream, drainStreamWithResume } from "@/cli/helpers/stream";

function stream(
  chunks: unknown[],
  error?: Error,
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk as LettaStreamingResponse;
      if (error) throw error;
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function approval(messageId: string, toolCallId: string, command: string) {
  return {
    message_type: "approval_request_message",
    id: messageId,
    otid: `${messageId}-otid`,
    run_id: "run-1",
    tool_call: {
      tool_call_id: toolCallId,
      name: "ShellCommand",
      arguments: JSON.stringify({ command }),
    },
  };
}

function reasoning(messageId: string, text: string) {
  return {
    message_type: "reasoning_message",
    id: messageId,
    otid: `${messageId}-otid`,
    run_id: "run-1",
    reasoning: text,
  };
}

function assistant(messageId: string, text: string) {
  return {
    message_type: "assistant_message",
    id: messageId,
    otid: `${messageId}-otid`,
    run_id: "run-1",
    content: text,
  };
}

function refusalRetry(messageIds?: string[]) {
  return {
    message_type: "event_message",
    run_id: "run-1",
    event_type: "refusal_retry",
    event_data:
      messageIds === undefined
        ? { discard_attempt: true }
        : { discard_attempt: true, message_ids: messageIds },
  };
}

function stop(stopReason: "end_turn" | "requires_approval") {
  return { message_type: "stop_reason", stop_reason: stopReason };
}

function lineSummary(buffers: ReturnType<typeof createBuffers>) {
  return toLines(buffers).map((line) =>
    line.kind === "tool_call"
      ? `tool_call:${line.toolCallId}:${line.phase}`
      : line.kind === "assistant" || line.kind === "reasoning"
        ? `${line.kind}:${line.text}`
        : line.kind,
  );
}

afterEach(() => {
  __testSetBackend(null);
});

describe("refusal_retry discard_attempt", () => {
  test("keeps only the retry attempt's tool call", async () => {
    const buffers = createBuffers("agent-test");
    const result = await drainStream(
      stream([
        reasoning("msg-a1-reasoning", "first try"),
        approval("msg-a1-tool", "tc-attempt-1", "rm -rf build"),
        refusalRetry(["msg-a1-reasoning", "msg-a1-tool"]),
        reasoning("msg-a2-reasoning", "second try"),
        approval("msg-a2-tool", "tc-attempt-2", "ls"),
        stop("requires_approval"),
      ]),
      buffers,
      () => {},
    );

    expect(result.stopReason).toBe("requires_approval");
    expect(result.approvals).toEqual([
      {
        toolCallId: "tc-attempt-2",
        toolName: "ShellCommand",
        toolArgs: '{"command":"ls"}',
        messageId: "msg-a2-tool",
      },
    ]);
    expect(lineSummary(buffers)).toEqual([
      "reasoning:second try",
      "tool_call:tc-attempt-2:ready",
    ]);
    expect(buffers.toolCallIdToLineId.has("tc-attempt-1")).toBe(false);
    expect(buffers.approvalsPending).toBe(true);
  });

  test("keeps end_turn when the discarded attempt had a tool call", async () => {
    const buffers = createBuffers("agent-test");
    const result = await drainStream(
      stream([
        assistant("msg-a1-text", "Let me run that."),
        approval("msg-a1-tool", "tc-attempt-1", "rm -rf build"),
        refusalRetry(["msg-a1-text", "msg-a1-tool"]),
        assistant("msg-a2-text", "I can't help with that."),
        stop("end_turn"),
      ]),
      buffers,
      () => {},
    );

    expect(result.stopReason).toBe("end_turn");
    expect(result.approvals).toEqual([]);
    expect(lineSummary(buffers)).toEqual(["assistant:I can't help with that."]);
    expect(buffers.approvalsPending).toBe(false);
  });

  test("handles consecutive retries and omitted message_ids", async () => {
    const buffers = createBuffers("agent-test");
    const result = await drainStream(
      stream([
        assistant("msg-done", "Earlier step."),
        approval("msg-a1-tool", "tc-attempt-1", "one"),
        refusalRetry(["msg-a1-tool"]),
        approval("msg-a2-tool", "tc-attempt-2", "two"),
        refusalRetry(),
        approval("msg-a3-tool", "tc-attempt-3", "three"),
        refusalRetry([]),
        approval("msg-a4-tool", "tc-attempt-4", "four"),
        stop("requires_approval"),
      ]),
      buffers,
      () => {},
    );

    expect(result.stopReason).toBe("requires_approval");
    expect(result.approvals?.map((a) => a.toolCallId)).toEqual([
      "tc-attempt-4",
    ]);
    expect(lineSummary(buffers)).toEqual([
      "assistant:Earlier step.",
      "tool_call:tc-attempt-4:ready",
    ]);
  });

  test("ignores refusal_retry events that do not discard the attempt", async () => {
    const buffers = createBuffers("agent-test");
    const result = await drainStream(
      stream([
        approval("msg-a1-tool", "tc-attempt-1", "ls"),
        {
          message_type: "event_message",
          event_type: "refusal_retry",
          event_data: { discard_attempt: false, message_ids: ["msg-a1-tool"] },
        },
        stop("requires_approval"),
      ]),
      buffers,
      () => {},
    );

    expect(result.approvals?.map((a) => a.toolCallId)).toEqual([
      "tc-attempt-1",
    ]);
    expect(lineSummary(buffers)).toEqual(["tool_call:tc-attempt-1:ready"]);
  });

  test("discards approvals from before a resumed stream", async () => {
    const streamRunMessages = mock(async () =>
      stream([
        { ...refusalRetry(["msg-a1-tool"]), seq_id: 3 },
        { ...assistant("msg-a2-text", "Done."), seq_id: 4 },
        { ...stop("end_turn"), run_id: "run-1", seq_id: 5 },
      ]),
    );
    __testSetBackend({
      capabilities: { streamResume: true },
      streamRunMessages,
    } as unknown as Backend);
    const buffers = createBuffers("agent-test");

    const result = await drainStreamWithResume(
      stream(
        [{ ...approval("msg-a1-tool", "tc-attempt-1", "rm"), seq_id: 2 }],
        new Error("initial stream disconnected"),
      ),
      buffers,
      () => {},
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      { initialDelayMs: 0, maxAttempts: 1, maxDelayMs: 0 },
    );

    expect(streamRunMessages).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe("end_turn");
    expect(result.approvals ?? []).toEqual([]);
    expect(lineSummary(buffers)).toEqual(["assistant:Done."]);
  });
});
