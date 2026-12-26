import { afterEach, describe, expect, mock, test } from "bun:test";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { __testSetBackend, type Backend } from "@/backend";
import { createBuffers } from "@/cli/helpers/accumulator";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { WIRE_LIMITS } from "./outbound-scheduler";
import type { LocalTransport } from "./transport";
import { drainTurnStreamWithEmission } from "./turn-stream";
import type { StartListenerOptions } from "./types";

const capabilities = {
  remoteMemfs: false,
  serverSideToolManagement: false,
  serverSecrets: false,
  promptRecompile: false,
  byokProviderRefresh: false,
  localModelCatalog: true,
  localMemfs: false,
};

class MockTransport implements LocalTransport {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

function createTestRuntime(transport: MockTransport) {
  const listener = createRuntime();
  const options: StartListenerOptions = {
    connectionId: "test-connection",
    wsUrl: "local://test",
    deviceId: "test-device",
    connectionName: "test-connection",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  subscribeListenerConnection(listener, options.connectionId, {
    agent_id: "agent-1",
    conversation_id: "conversation-1",
  });
  return getOrCreateScopedRuntime(listener, "agent-1", "conversation-1");
}

function stream(
  chunks: LettaStreamingResponse[],
  error?: Error,
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
      if (error) throw error;
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function ping(runId: string, seqId: number): LettaStreamingResponse {
  return {
    message_type: "ping",
    run_id: runId,
    seq_id: seqId,
  } as unknown as LettaStreamingResponse;
}

function stop(
  runId: string,
  seqId: number,
  stopReason: "end_turn" | "error" | "requires_approval",
): LettaStreamingResponse {
  return {
    message_type: "stop_reason",
    run_id: runId,
    seq_id: seqId,
    stop_reason: stopReason,
  } as LettaStreamingResponse;
}

function backendThatFailsFirstResume(): { startingAfter: number[] } {
  const startingAfter: number[] = [];
  const streamRunMessages = mock(
    async (_runId: string, body: { starting_after?: number | null }) => {
      startingAfter.push(body.starting_after ?? -1);
      if (startingAfter.length === 1) {
        throw new Error("socket closed unexpectedly");
      }
      return stream([stop("run-1", 2, "end_turn")]);
    },
  );
  const retrieveRun = mock(async () => {
    throw new Error("socket closed unexpectedly");
  });
  __testSetBackend({
    capabilities,
    streamRunMessages,
    retrieveRun,
  } as unknown as Backend);
  return { startingAfter };
}

afterEach(() => {
  __testSetBackend(null as unknown as Backend);
});

describe("listener stream display limits", () => {
  const base = {
    id: "msg-1",
    date: new Date(0).toISOString(),
    run_id: "run-1",
    seq_id: 1,
  };

  async function drainThroughApproval(chunk: LettaStreamingResponse) {
    const transport = new MockTransport();
    const runtime = createTestRuntime(transport);
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const approval = {
      ...base,
      id: "msg-2",
      seq_id: 2,
      message_type: "approval_request_message",
      tool_call: { tool_call_id: "next", name: "Read", arguments: "{}" },
    } as const;
    try {
      const { result } = await drainTurnStreamWithEmission(
        stream([chunk, approval, stop("run-1", 3, "requires_approval")]),
        createBuffers("agent-1"),
        transport,
        runtime,
        {
          agentId: "agent-1",
          conversationId: "conversation-1",
          turnLease,
          turnCorrelation: {
            resolveClientMessageIds: () => [],
            appendDequeuedBatch: () => {},
            observeRun: () => {},
          },
          msgRunIds: [],
          runId: undefined,
        },
      );
      expect(turnLease.signal.aborted).toBe(false);
      expect(result.stopReason).toBe("requires_approval");
      expect(result.approval?.toolCallId).toBe("next");
      const deltas = transport.sent.flatMap((payload) => {
        expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(
          WIRE_LIMITS.SCOPE_BYTES,
        );
        const frame = JSON.parse(payload);
        return frame.type === "stream_delta" ? [frame.delta] : [];
      });
      expect(deltas[1]).toMatchObject(approval);
      expect(deltas[2]?.stop_reason).toBe("requires_approval");
      return deltas[0];
    } finally {
      runtime.turnLifecycle.finish(turnLease, "cancelled");
    }
  }

  test("a multi-image user echo keeps its identity and a bounded text preview", async () => {
    const image = {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: "A".repeat(WIRE_LIMITS.SCOPE_BYTES / 2),
      },
    } as const;
    const delta = await drainThroughApproval({
      ...base,
      message_type: "user_message",
      otid: "input-1",
      content: [{ type: "text", text: "Compare these" }, image, image],
    });
    expect(delta).toMatchObject({
      ...base,
      message_type: "user_message",
      otid: "input-1",
    });
    expect(
      Buffer.byteLength(JSON.stringify(delta.content)),
    ).toBeLessThanOrEqual(WIRE_LIMITS.SCOPE_BYTES / 2);
    expect(delta.content[0].text).toContain("Compare these");
  });

  test("an oversized batch of tool returns keeps the call IDs and statuses", async () => {
    const result = {
      tool_call_id: "call-0",
      status: "success" as const,
      tool_return: "\u0000".repeat(25_000),
    };
    const tool_returns = Array.from({ length: 32 }, (_, i) => ({
      ...result,
      tool_call_id: `call-${i}`,
    }));
    const delta = await drainThroughApproval({
      ...base,
      message_type: "tool_return_message",
      ...result,
      tool_returns,
    });
    expect(delta).toMatchObject({
      message_type: "tool_return_message",
      tool_returns: tool_returns.map(({ tool_call_id, status }) => ({
        tool_call_id,
        status,
      })),
    });
  });

  test("a delta that only exceeds the limit with its wire stamp warns and continues", async () => {
    const chunk = {
      ...base,
      message_type: "assistant_message",
      content: "",
    } as const;
    const overhead = Buffer.byteLength(
      JSON.stringify({
        type: "stream_delta",
        delta: { ...chunk, type: "message" },
        runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
      }),
    );
    const delta = await drainThroughApproval({
      ...chunk,
      content: "a".repeat(WIRE_LIMITS.SCOPE_BYTES - overhead),
    });
    expect(delta).toMatchObject({ message_type: "status", level: "warning" });
  });
});

describe("listener stream resume policy", () => {
  test("lost recovery authority records the run but emits no stale stream state", async () => {
    const transport = new MockTransport();
    const runtime = createTestRuntime(transport);
    const turnLease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });
    const msgRunIds: string[] = [];
    try {
      await drainTurnStreamWithEmission(
        stream([ping("run-stale", 1), stop("run-stale", 2, "end_turn")]),
        createBuffers("agent-1"),
        transport,
        runtime,
        {
          agentId: "agent-1",
          conversationId: "conversation-1",
          turnLease,
          turnCorrelation: {
            resolveClientMessageIds: () => [],
            appendDequeuedBatch: () => {},
            observeRun: () => {},
          },
          msgRunIds,
          runId: undefined,
          authorityGuard: () => false,
        },
      );
      expect(msgRunIds).toEqual(["run-stale"]);
      expect(transport.sent).toEqual([]);
    } finally {
      runtime.turnLifecycle.finish(turnLease, "cancelled");
    }
  });

  test("a superseded turn cannot publish after its pending evidence write completes", async () => {
    const transport = new MockTransport();
    const runtime = createTestRuntime(transport);
    const options = {
      origin: "message" as const,
      workingDirectory: process.cwd(),
    };
    const turnLease = runtime.turnLifecycle.begin(options);
    const msgRunIds: string[] = [];
    await drainTurnStreamWithEmission(
      stream([ping("old-run", 1), stop("old-run", 2, "end_turn")]),
      createBuffers("agent-1"),
      transport,
      runtime,
      {
        agentId: "agent-1",
        conversationId: "conversation-1",
        turnLease,
        msgRunIds,
        runId: undefined,
        turnCorrelation: {
          resolveClientMessageIds: () => [],
          appendDequeuedBatch: () => {},
          observeRun: () => {},
        },
        recoveryEvidenceWriter: async () => {
          runtime.turnLifecycle.requestCancellation({ cause: "transport" });
          runtime.turnLifecycle.finish(turnLease, "cancelled");
          const replacement = runtime.turnLifecycle.begin(options);
          runtime.turnLifecycle.setRunId(replacement, "new-run");
          return undefined;
        },
      },
    );
    expect(transport.sent).toEqual([]);
    expect(msgRunIds).toEqual([]);
    expect(runtime.activeRunId).toBe("new-run");
  });

  test("turn drain retries the run stream after the first resume fails", async () => {
    const { startingAfter } = backendThatFailsFirstResume();
    const transport = new MockTransport();
    const runtime = createTestRuntime(transport);
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const msgRunIds: string[] = [];

    try {
      const drained = await drainTurnStreamWithEmission(
        stream([ping("run-1", 1)], new Error("socket closed unexpectedly")),
        createBuffers("agent-1"),
        transport,
        runtime,
        {
          agentId: "agent-1",
          conversationId: "conversation-1",
          turnLease,
          turnCorrelation: {
            resolveClientMessageIds: () => [],
            appendDequeuedBatch: () => {},
            observeRun: () => {},
          },
          msgRunIds,
          runId: undefined,
        },
      );

      expect(drained.result.stopReason).toBe("end_turn");
      expect(drained.runId).toBe("run-1");
      expect(msgRunIds).toEqual(["run-1"]);
      expect(startingAfter).toEqual([1, 1]);
    } finally {
      runtime.turnLifecycle.finish(turnLease, "end_turn");
    }
  });
});
