import { afterEach, expect, test } from "bun:test";
import WebSocket from "ws";
import {
  getOrCreateProcessTransport,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  suspendListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { scheduleQueuePump } from "./queue";
import { setActiveRuntime } from "./runtime";
import { isListenerTransportOpen } from "./transport";
import type { IncomingMessage, StartListenerOptions } from "./types";

class MockSocket {
  readyState: number = WebSocket.OPEN;
  sentPayloads: string[] = [];

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }
}

function makeListenerOptions(): StartListenerOptions {
  return {
    connectionId: "conn-boundary-test",
    wsUrl: "wss://example.test/ws",
    deviceId: "device-boundary-test",
    connectionName: "listener-boundary-test",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function queuedMessage(clientMessageId: string) {
  return {
    type: "message" as const,
    agentId: "agent-1",
    conversationId: "conv-1",
    messages: [
      {
        role: "user" as const,
        content: clientMessageId,
        client_message_id: clientMessageId,
      },
    ],
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for listener state");
}

afterEach(() => {
  setActiveRuntime(null);
});

test("a queued input drains once after its scheduled socket is replaced", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const options = makeListenerOptions();
  const oldSocket = new MockSocket();
  const newSocket = new MockSocket();
  const oldTransport = oldSocket as unknown as WebSocket;
  const newTransport = newSocket as unknown as WebSocket;
  setActiveRuntime(listener);
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: oldTransport,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  subscribeListenerConnection(listener, options.connectionId, {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });

  let finishDirectTurn!: () => void;
  runtime.messageQueue = new Promise<void>((resolve) => {
    finishDirectTurn = resolve;
  });
  expect(
    enqueueInboundUserMessage(runtime, queuedMessage("cm-reconnect")),
  ).toBe(true);
  const processed: string[] = [];
  const processQueuedTurn = async () => {
    processed.push("cm-reconnect");
  };
  scheduleQueuePump(runtime, oldTransport, options, processQueuedTurn);

  oldSocket.readyState = WebSocket.CLOSED;
  suspendListenerConnection(listener, options.connectionId);
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: newTransport,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  scheduleQueuePump(
    runtime,
    getOrCreateProcessTransport(listener),
    options,
    processQueuedTurn,
  );
  scheduleQueuePump(runtime, oldTransport, options, processQueuedTurn);
  finishDirectTurn();
  await runtime.messageQueue;

  expect(processed).toEqual(["cm-reconnect"]);
  expect(runtime.queueRuntime.length).toBe(0);
  expect(runtime.queuedMessagesByItemId.size).toBe(0);
  expect(oldSocket.sentPayloads).toEqual([]);
  expect(newSocket.sentPayloads.length).toBeGreaterThan(0);
});

test("an unrelated connection cannot drain a disconnected conversation", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const optionsA = makeListenerOptions();
  const optionsB = { ...makeListenerOptions(), connectionId: "conn-b" };
  const oldA = new MockSocket();
  const newA = new MockSocket();
  const socketB = new MockSocket();
  setActiveRuntime(listener);
  openListenerConnection({
    runtime: listener,
    connectionId: optionsA.connectionId,
    writer: oldA as unknown as WebSocket,
    options: optionsA,
  });
  markListenerConnectionInitialized(listener, optionsA.connectionId);
  subscribeListenerConnection(listener, optionsA.connectionId, {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });
  expect(enqueueInboundUserMessage(runtime, queuedMessage("only-a"))).toBe(
    true,
  );
  const processed: string[] = [];
  const processQueuedTurn = async () => {
    processed.push("only-a");
  };
  scheduleQueuePump(
    runtime,
    oldA as unknown as WebSocket,
    optionsA,
    processQueuedTurn,
  );

  oldA.readyState = WebSocket.CLOSED;
  suspendListenerConnection(listener, optionsA.connectionId);
  openListenerConnection({
    runtime: listener,
    connectionId: optionsB.connectionId,
    writer: socketB as unknown as WebSocket,
    options: optionsB,
  });
  markListenerConnectionInitialized(listener, optionsB.connectionId);
  subscribeListenerConnection(listener, optionsB.connectionId, {
    agent_id: "agent-2",
    conversation_id: "conv-2",
  });
  const processTransport = getOrCreateProcessTransport(listener);
  expect(isListenerTransportOpen(processTransport)).toBe(true);
  scheduleQueuePump(runtime, processTransport, optionsB, processQueuedTurn);
  await runtime.messageQueue;
  expect(processed).toEqual([]);
  expect(runtime.queueRuntime.length).toBe(1);
  expect(runtime.queuedMessagesByItemId.size).toBe(1);
  expect(socketB.sentPayloads).toEqual([]);

  openListenerConnection({
    runtime: listener,
    connectionId: optionsA.connectionId,
    writer: newA as unknown as WebSocket,
    options: optionsA,
  });
  markListenerConnectionInitialized(listener, optionsA.connectionId);
  scheduleQueuePump(runtime, processTransport, optionsA, processQueuedTurn);
  await runtime.messageQueue;
  expect(processed).toEqual(["only-a"]);
  expect(runtime.queueRuntime.length).toBe(0);
  expect(newA.sentPayloads.length).toBeGreaterThan(0);
  expect(socketB.sentPayloads).toEqual([]);
});

test.each([false, true])(
  "an HTTP-owned turn drains without a subscriber (unrelated connection: %s)",
  async (withConnection) => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const options = makeListenerOptions();
    setActiveRuntime(listener);
    if (withConnection) {
      openListenerConnection({
        runtime: listener,
        connectionId: options.connectionId,
        writer: new MockSocket() as unknown as WebSocket,
        options,
      });
      markListenerConnectionInitialized(listener, options.connectionId);
      subscribeListenerConnection(listener, options.connectionId, {
        agent_id: "agent-1",
        conversation_id: "conv-other",
      });
    }
    expect(
      enqueueInboundUserMessage(runtime, {
        ...queuedMessage("http"),
        noCoalesce: true,
        processOwnedTurn: true,
      }),
    ).toBe(true);
    expect(enqueueInboundUserMessage(runtime, queuedMessage("ws"))).toBe(true);
    const processed: IncomingMessage[] = [];
    scheduleQueuePump(
      runtime,
      getOrCreateProcessTransport(listener),
      options,
      async (turn) => {
        processed.push(turn);
      },
    );
    await runtime.messageQueue;
    expect(processed).toHaveLength(1);
    expect(processed[0]?.processOwnedTurn).toBe(true);
    expect(processed[0]?.messages).toMatchObject(
      queuedMessage("http").messages,
    );
    expect(runtime.queueRuntime.length).toBe(1);
    expect([...runtime.queuedMessagesByItemId.values()]).toEqual([
      queuedMessage("ws"),
    ]);
  },
);

test("an active pump switches transport after reconnect without replaying its turn", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const options = makeListenerOptions();
  const oldSocket = new MockSocket();
  const newSocket = new MockSocket();
  const oldTransport = oldSocket as unknown as WebSocket;
  const newTransport = newSocket as unknown as WebSocket;
  setActiveRuntime(listener);
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: oldTransport,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  subscribeListenerConnection(listener, options.connectionId, {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });

  let finishFirstTurn!: () => void;
  const firstTurnFinished = new Promise<void>((resolve) => {
    finishFirstTurn = resolve;
  });
  const processed: string[] = [];
  const processQueuedTurn = async (turn: IncomingMessage) => {
    const message = turn.messages[0];
    processed.push(
      message && "content" in message ? String(message.content) : "missing",
    );
    if (processed.length === 1) await firstTurnFinished;
  };
  expect(enqueueInboundUserMessage(runtime, queuedMessage("first"))).toBe(true);
  scheduleQueuePump(runtime, oldTransport, options, processQueuedTurn);
  await waitFor(() => processed.length === 1 && runtime.queuePumpActive);
  expect(enqueueInboundUserMessage(runtime, queuedMessage("second"))).toBe(
    true,
  );
  oldSocket.readyState = WebSocket.CLOSED;
  suspendListenerConnection(listener, options.connectionId);
  openListenerConnection({
    runtime: listener,
    connectionId: options.connectionId,
    writer: newTransport,
    options,
  });
  markListenerConnectionInitialized(listener, options.connectionId);
  subscribeListenerConnection(listener, options.connectionId, {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });
  scheduleQueuePump(
    runtime,
    getOrCreateProcessTransport(listener),
    options,
    processQueuedTurn,
  );
  finishFirstTurn();
  await waitFor(() => processed.length === 2 && !runtime.queuePumpActive);
  await runtime.messageQueue;

  expect(processed).toEqual(["first", "second"]);
  expect(runtime.queueRuntime.length).toBe(0);
  expect(newSocket.sentPayloads.length).toBeGreaterThan(0);
});

test("cancelled and dequeued items report their own routing contexts", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const socket = new MockSocket();
  listener.socket = socket as unknown as WebSocket;
  setActiveRuntime(listener);
  runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
    routingContexts: [
      { client_message_id: "active", routing_context: { sender: "active" } },
    ],
  });
  for (const id of ["cancelled", "dequeued"]) {
    enqueueInboundUserMessage(runtime, {
      ...queuedMessage(id),
      routingContext: { sender: id },
    });
  }
  const [cancelled] = runtime.queueRuntime.items;
  if (!cancelled) throw new Error("Missing queued input");
  runtime.queueRuntime.removeItem(cancelled.id);
  runtime.queueRuntime.consumeItems(1);
  await Bun.sleep(0);
  expect(socket.sentPayloads.map((frame) => JSON.parse(frame))).toContainEqual(
    expect.objectContaining({
      type: "update_queue",
      removed: ["cancelled", "dequeued"].map((id) => ({
        client_message_id: id,
        disposition: id,
        source: "user",
        routing_context: { sender: id },
      })),
    }),
  );
});
