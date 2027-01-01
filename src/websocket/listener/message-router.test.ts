import { afterEach, describe, expect, mock, test } from "bun:test";
import WebSocket from "ws";
import { clearExternalTools } from "@/tools/manager";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { scheduleQueuePump } from "./queue";
import { setActiveRuntime } from "./runtime";
import type {
  IncomingMessage,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

class MockSocket {
  readyState = WebSocket.OPEN;
  sentPayloads: string[] = [];

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }
}

function makeListenerOptions(): StartListenerOptions {
  return {
    connectionId: "conn-test",
    wsUrl: "wss://example.test/ws",
    deviceId: "device-test",
    connectionName: "listener-test",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function initializeMockConnection(
  listener: ListenerRuntime,
  socket: MockSocket,
): void {
  const connection = openListenerConnection({
    runtime: listener,
    connectionId: "conn-test",
    writer: socket as unknown as WebSocket,
    options: makeListenerOptions(),
  });
  markListenerConnectionInitialized(listener, "conn-test", connection);
  subscribeListenerConnection(listener, "conn-test", {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for listener state");
}

describe("listener message router ownership handoff", () => {
  afterEach(() => {
    clearExternalTools();
    setActiveRuntime(null);
  });

  test("a direct message that loses the idle race is queued and later drained", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    const opts = makeListenerOptions();
    const processIncomingMessage = mock(async () => {});
    const processedTurns: IncomingMessage[] = [];
    const processQueuedTurn = mock(async (queuedTurn: IncomingMessage) => {
      processedTurns.push(queuedTurn);
    });
    const trackListenerError = mock(() => {});
    const sent: unknown[] = [];
    let releaseMessageQueue!: () => void;
    runtime.messageQueue = new Promise<void>((resolve) => {
      releaseMessageQueue = resolve;
    });
    setActiveRuntime(listener);

    const handleMessage = createListenerMessageHandler({
      runtime: listener,
      socket: socket as unknown as WebSocket,
      opts,
      processQueuedTurn,
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime: () => runtime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend: (_target, payload) => {
        sent.push(payload);
        return true;
      },
      runDetachedListenerTask: () => {},
      trackListenerError,
      processIncomingMessage,
    });

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "input-race",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "create_message",
            messages: [
              {
                role: "user",
                content: "do not drop me",
                client_message_id: "cm-input-race",
              },
            ],
          },
        }),
      ),
    );
    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "input-race-retry",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "create_message",
            messages: [
              {
                role: "user",
                content: "do not drop me",
                client_message_id: "cm-input-race",
              },
            ],
          },
        }),
      ),
    );
    const recoveryLease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });

    releaseMessageQueue();
    await runtime.messageQueue;
    await waitFor(
      () => !runtime.queuePumpActive && !runtime.queuePumpScheduled,
    );

    expect(processIncomingMessage).not.toHaveBeenCalled();
    expect(trackListenerError).not.toHaveBeenCalled();
    expect(runtime.queueRuntime.length).toBe(1);
    expect(runtime.queuedMessagesByItemId.size).toBe(1);

    runtime.turnLifecycle.finish(recoveryLease, "end_turn");
    scheduleQueuePump(
      runtime,
      socket as unknown as WebSocket,
      opts,
      processQueuedTurn,
    );
    await waitFor(
      () => processedTurns.length === 1 && runtime.queueRuntime.length === 0,
    );

    expect(processedTurns[0]?.messages).toEqual([
      {
        role: "user",
        content: "do not drop me",
        client_message_id: "cm-input-race",
        otid: "cm-input-race",
      },
    ]);
    expect(runtime.queuedMessagesByItemId.size).toBe(0);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "input_accepted",
        request_id: "input-race",
        accepted: true,
        disposition: "queued",
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "input_accepted",
        request_id: "input-race-retry",
        accepted: true,
        disposition: "queued",
      }),
    );
  });

  test("preserves the acting user on a queued input and deduplicates retries", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    const sent: unknown[] = [];
    let receivedActingUserId: string | undefined;
    const processQueuedTurn = mock(async (incoming: IncomingMessage) => {
      receivedActingUserId = incoming.actingUserId;
    });
    setActiveRuntime(listener);
    const handleMessage = createListenerMessageHandler({
      runtime: listener,
      socket: socket as unknown as WebSocket,
      opts: makeListenerOptions(),
      processIncomingMessage: async () => {},
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime: () => runtime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend: (_target, payload) => {
        sent.push(payload);
        return true;
      },
      runDetachedListenerTask: () => {},
      trackListenerError: () => {},
      processQueuedTurn,
    });

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "input-direct",
          runtime: {
            agent_id: "agent-1",
            conversation_id: "conv-1",
            acting_user_id: "cloud-user-1",
          },
          payload: {
            kind: "create_message",
            messages: [
              {
                role: "user",
                content: "start now",
                client_message_id: "cm-input-direct",
              },
            ],
          },
        }),
      ),
    );
    await runtime.messageQueue;

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "input-direct-retry",
          runtime: {
            agent_id: "agent-1",
            conversation_id: "conv-1",
            acting_user_id: "cloud-user-1",
          },
          payload: {
            kind: "create_message",
            messages: [
              {
                role: "user",
                content: "start now",
                client_message_id: "cm-input-direct",
              },
            ],
          },
        }),
      ),
    );
    await runtime.messageQueue;

    expect(processQueuedTurn).toHaveBeenCalledTimes(1);
    expect(receivedActingUserId).toBe("cloud-user-1");
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "input_accepted",
        request_id: "input-direct",
        accepted: true,
        disposition: "queued",
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "input_accepted",
        request_id: "input-direct-retry",
        accepted: true,
        disposition: "started",
      }),
    );
  });

  test("rejects an invalid response format through input_accepted", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const sent: unknown[] = [];
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const handleMessage = createListenerMessageHandler({
      runtime: listener,
      socket: socket as unknown as WebSocket,
      opts: makeListenerOptions(),
      processQueuedTurn: async () => {},
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime: () => runtime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend: (_target, payload) => {
        sent.push(payload);
        return true;
      },
      runDetachedListenerTask: () => {},
      trackListenerError: () => {},
      processIncomingMessage: async () => {},
    });

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "invalid-response-format",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "create_message",
            messages: [{ role: "user", content: "hello" }],
            response_format: { type: "text" },
          },
        }),
      ),
    );

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "input_accepted",
        request_id: "invalid-response-format",
        accepted: false,
        error: "response_format.type must be json_schema",
      }),
    );
  });

  test.each(["shutdown", "cancelled"] as const)(
    "queue clear for %s reports only explicit cancellations",
    async (reason) => {
      const listener = createRuntime();
      const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
      const socket = new MockSocket();
      initializeMockConnection(listener, socket);
      listener.transport = listener.connections.get("conn-test")?.writer;
      enqueueInboundUserMessage(runtime, {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        messages: [
          { role: "user", content: "queued", client_message_id: "cm-queued" },
        ],
      });
      await runtime.queueRuntime.clear(reason);
      const updates = socket.sentPayloads
        .map((payload) => JSON.parse(payload))
        .filter((frame) => frame.type === "update_queue");
      expect(updates).toMatchObject([
        {
          queue: [],
          removed:
            reason === "shutdown"
              ? []
              : [{ client_message_id: "cm-queued", disposition: "cancelled" }],
        },
      ]);
    },
  );

  test("resume_queue releases interrupt-parked items and broadcasts paused flags", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    listener.socket = socket as unknown as WebSocket;
    const sent: unknown[] = [];
    const processedTurns: IncomingMessage[] = [];
    setActiveRuntime(listener);

    const handleMessage = createListenerMessageHandler({
      runtime: listener,
      socket: socket as unknown as WebSocket,
      opts: makeListenerOptions(),
      processQueuedTurn: async (incoming) => {
        processedTurns.push(incoming);
      },
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime: () => runtime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend: (_target, payload) => {
        sent.push(payload);
        return true;
      },
      runDetachedListenerTask: () => {},
      trackListenerError: () => {},
      processIncomingMessage: async () => {},
    });

    expect(
      enqueueInboundUserMessage(runtime, {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        messages: [
          { role: "user", content: "parked", client_message_id: "cm-parked" },
        ],
      }),
    ).toBe(true);
    expect(runtime.queueRuntime.pause()).toBe(1);
    await Promise.resolve();
    const snapshots = () =>
      socket.sentPayloads
        .map(
          (payload) =>
            JSON.parse(payload) as {
              type: string;
              queue?: Array<{ paused?: boolean }>;
            },
        )
        .filter((payload) => payload.type === "update_queue");
    expect(snapshots().at(-1)?.queue).toEqual([
      expect.objectContaining({ paused: true }),
    ]);

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "resume_queue",
          request_id: "resume-1",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
        }),
      ),
    );
    await waitFor(() => processedTurns.length === 1);

    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "resume_queue_response",
        request_id: "resume-1",
        resumed: 1,
        success: true,
      }),
    );
    expect(runtime.queueRuntime.length).toBe(0);
    expect(JSON.stringify(processedTurns[0]?.messages)).toContain("parked");
    const lastQueue = snapshots().at(-1)?.queue ?? [];
    expect(lastQueue.some((item) => item.paused)).toBe(false);
  });
});
