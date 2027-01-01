import { expect, test } from "bun:test";
import { APIError } from "@letta-ai/letta-client/error";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { consumeQueuedTurn } from "./queue";
import {
  emitLoopErrorNotice,
  getConsumerLoopErrorMessage,
} from "./recoverable-notices";
import type { ListenerTransport } from "./transport";
import { finishListenerTurn } from "./turn-terminal";

test.each(["end_turn", "error"] as const)(
  "finishListenerTurn emits exactly one correlated terminal event (%s)",
  (stopReason) => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const sent: string[] = [];
    const socket: ListenerTransport = {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: (payload: string) => sent.push(payload),
    };
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });

    expect(
      finishListenerTurn(runtime, lease, {
        turnId: "turn-1",
        stopReason,
        ...(stopReason === "error"
          ? {
              errorNotice: {
                message: "Message author is not authorized",
                clientMessageIds: ["cm-1"],
              },
            }
          : {}),
        socket,
        runId: "run-1",
        agentId: "agent-1",
        conversationId: "conv-1",
        usage: { total_tokens: 42, step_count: 2 },
      }).finished,
    ).toBe(true);
    expect(
      finishListenerTurn(runtime, lease, {
        turnId: "turn-1",
        stopReason,
        ...(stopReason === "error"
          ? {
              errorNotice: {
                message: "Message author is not authorized",
                clientMessageIds: ["cm-1"],
              },
            }
          : {}),
        socket,
        runId: "run-1",
        agentId: "agent-1",
        conversationId: "conv-1",
      }).finished,
    ).toBe(false);

    const terminalEvents = sent
      .map((payload) => JSON.parse(payload) as Record<string, unknown>)
      .filter((message) => message.type === "turn_finished");
    expect(terminalEvents).toEqual([
      expect.objectContaining({
        type: "turn_finished",
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
        turn_id: "turn-1",
        run_id: "run-1",
        stop_reason: stopReason,
        usage: { total_tokens: 42, step_count: 2 },
      }),
    ]);
    expect(
      sent.filter((payload) => payload.includes('"message_type":"loop_error"')),
    ).toHaveLength(stopReason === "error" ? 1 : 0);
  },
);

test("exhausted deployment recovery emits one audience-safe terminal failure", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const sent: string[] = [];
  const socket: ListenerTransport = {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sent.push(payload),
  };
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const errorInfo = {
    message: "Cloud API deployment interrupted the accepted run",
    error_type: "internal_error",
    error_code: "cloud_api_deployment_interrupted",
    status_code: 503,
    retryable: true,
    run_id: "run-1",
  };
  const terminalError = getConsumerLoopErrorMessage({
    message: errorInfo.message,
    errorInfo,
  });

  finishListenerTurn(runtime, lease, {
    turnId: "turn-1",
    stopReason: "error",
    socket,
    runId: "run-1",
    agentId: "agent-1",
    conversationId: "conv-1",
    error: terminalError,
  });
  emitLoopErrorNotice(socket, runtime, {
    message: errorInfo.message,
    stopReason: "error",
    isTerminal: true,
    runId: "run-1",
    agentId: "agent-1",
    conversationId: "conv-1",
    errorInfo,
  });

  const payloads = sent.map((payload) => JSON.parse(payload));
  const loopErrors = payloads.filter(
    (payload) =>
      payload.type === "stream_delta" &&
      payload.delta?.message_type === "loop_error",
  );
  expect(loopErrors).toHaveLength(1);
  expect(loopErrors[0]?.delta).toMatchObject({
    message: "Service temporarily unavailable. Please retry your request.",
    is_terminal: true,
  });
  expect(JSON.stringify(payloads)).not.toContain(
    "cloud_api_deployment_interrupted",
  );
  expect(JSON.stringify(payloads)).not.toContain("deployment interrupted");
});

test("consumer terminal errors hide Cloud API shutdown metadata", () => {
  const error = new APIError(
    503,
    {
      error: "Service temporarily unavailable. Please retry your request.",
      errorCode: "cloud_api_shutting_down",
      admitted: false,
      retryable: true,
    },
    undefined,
    new Headers({ "Retry-After": "1" }),
  );

  const message = getConsumerLoopErrorMessage({
    message: error.message,
    error,
  });

  expect(message).toBe(
    "Service temporarily unavailable. Please retry your request.",
  );
  expect(message).not.toContain("cloud_api_shutting_down");
});

test.each(["error", "llm_api_error", "max_steps"] as const)(
  "terminal %s releases the next queued input",
  (stopReason) => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    expect(
      enqueueInboundUserMessage(runtime, {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        messages: [{ role: "user", content: "next", otid: "next" }],
      }),
    ).toBe(true);
    expect(
      finishListenerTurn(runtime, lease, {
        stopReason,
        conversationId: "conv-1",
      }).finished,
    ).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toMatchObject([
      { otid: "next" },
    ]);
  },
);
