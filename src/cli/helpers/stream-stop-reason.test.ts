import { describe, expect, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { createBuffers } from "@/cli/helpers/accumulator";
import { drainStream } from "@/cli/helpers/stream";

function makeStreamWithToolCall(
  toolCallId = "tc-1",
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      yield {
        message_type: "tool_call_message",
        id: "msg-1",
        tool_call: {
          tool_call_id: toolCallId,
          name: "Bash",
          arguments: '{"command":"ls"}',
        },
      } as LettaStreamingResponse;
      throw new Error("simulated network drop");
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

describe("drainStream stop reason", () => {
  test("removes incomplete tools from terminal llm_api_error streams", async () => {
    const fakeStream = {
      controller: new AbortController(),
      async *[Symbol.asyncIterator]() {
        yield {
          message_type: "approval_request_message",
          tool_call: {
            tool_call_id: "tc-failed-run",
            name: "exec_command",
            arguments: '{"cmd":"git status"}',
          },
        } as LettaStreamingResponse;
        yield {
          message_type: "stop_reason",
          stop_reason: "llm_api_error",
        } as LettaStreamingResponse;
        throw new Error("peer closed connection");
      },
    } as unknown as Stream<LettaStreamingResponse>;

    const buffers = createBuffers("agent-test");
    const result = await drainStream(
      fakeStream,
      buffers,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
    );

    expect(result.stopReason).toBe("llm_api_error");
    expect(
      Array.from(buffers.byId.values()).some(
        (line) => line.kind === "tool_call" && line.phase !== "finished",
      ),
    ).toBe(false);
    expect(buffers.interrupted).toBe(false);
  });

  test("coerces end_turn with pending approvals into requires_approval", async () => {
    const fakeStream = {
      controller: new AbortController(),
      async *[Symbol.asyncIterator]() {
        yield {
          message_type: "approval_request_message",
          id: "message-approval-1",
          tool_call: {
            tool_call_id: "tc-end-turn",
            name: "ShellCommand",
            arguments: '{"command":"pwd"}',
          },
        } as LettaStreamingResponse;
        yield {
          message_type: "stop_reason",
          stop_reason: "end_turn",
        } as LettaStreamingResponse;
      },
    } as unknown as Stream<LettaStreamingResponse>;

    const buffers = createBuffers("agent-test");
    const result = await drainStream(fakeStream, buffers, () => {});

    expect(result.stopReason).toBe("requires_approval");
    expect(result.sawStopReasonChunk).toBe(true);
    expect(result.approvals).toEqual([
      {
        toolCallId: "tc-end-turn",
        toolName: "ShellCommand",
        toolArgs: '{"command":"pwd"}',
        messageId: "message-approval-1",
      },
    ]);
    const line = buffers.byId.get("tc-end-turn");
    expect(line?.kind).toBe("tool_call");
    if (line?.kind === "tool_call") {
      expect(line.phase).toBe("ready");
    }
  });

  test("stream error cancels in-progress tool calls by default (skipCancelToolsOnError=false)", async () => {
    const buffers = createBuffers("agent-test");
    await drainStream(makeStreamWithToolCall("tc-1"), buffers, () => {});

    const toolLine = buffers.byId.get("tc-1");
    expect(toolLine?.kind).toBe("tool_call");
    const tl = toolLine as {
      kind: string;
      phase?: string;
      resultOk?: boolean;
      resultText?: string;
    };
    expect(tl.phase).toBe("finished");
    expect(tl.resultOk).toBe(false);
    expect(tl.resultText).toBe("Stream error");
  });

  test("stream error leaves tool calls in running state when skipCancelToolsOnError=true", async () => {
    const buffers = createBuffers("agent-test");
    await drainStream(
      makeStreamWithToolCall("tc-2"),
      buffers,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      true,
    );

    const toolLine = buffers.byId.get("tc-2");
    expect(toolLine?.kind).toBe("tool_call");
    const tl2 = toolLine as { kind: string; phase?: string };
    expect(tl2.phase).not.toBe("finished");
    expect(buffers.interrupted).toBe(true);
  });
});
