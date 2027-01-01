import { afterEach, expect, mock, test } from "bun:test";
import type WebSocket from "ws";
import { serializeInputAdmission } from "@/websocket/listener/state/input-output";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  getInputDisposition,
  ordinaryInputIdentity,
  teleportInputIdentity,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { setActiveRuntime } from "./runtime";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
  PendingTeleport,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

const socket = {
  readyState: 1,
  bufferedAmount: 0,
  isOpen: () => true,
  send: () => {},
};

function makeOptions(): StartListenerOptions {
  return {
    connectionId: "conn-admission",
    wsUrl: "local://test",
    deviceId: "device",
    connectionName: "test",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function parkQueueItem(runtime: ConversationRuntime, content: string): void {
  runtime.queueRuntime.enqueue({
    kind: "message",
    source: "user",
    content,
    clientMessageId: `cm-${content}`,
    agentId: "agent-1",
    conversationId: "conversation-1",
  } as Parameters<typeof runtime.queueRuntime.enqueue>[0]);
}

function failNextQueueWrite(runtime: ConversationRuntime): void {
  const realEnqueue = runtime.queueRuntime.enqueue.bind(runtime.queueRuntime);
  let armed = true;
  runtime.queueRuntime.enqueue = ((
    item: Parameters<typeof runtime.queueRuntime.enqueue>[0],
  ) => {
    if (armed) {
      armed = false;
      throw new Error("queue write failed");
    }
    return realEnqueue(item);
  }) as typeof runtime.queueRuntime.enqueue;
}

function faultyTeleportMap(): Map<string, PendingTeleport> {
  const pendingTeleports = new Map<string, PendingTeleport>();
  const realIterator = pendingTeleports[Symbol.iterator].bind(pendingTeleports);
  let armed = true;
  Object.defineProperty(pendingTeleports, Symbol.iterator, {
    configurable: true,
    value: () => {
      if (armed) {
        armed = false;
        throw new Error("teleport state read failed");
      }
      return realIterator();
    },
  });
  return pendingTeleports;
}

function setupRouter(params: {
  listener: ListenerRuntime;
  runtime: ConversationRuntime;
  sent: unknown[];
  tasks: Promise<void>[];
  wire?: string[];
  trackListenerError: (
    errorType: string,
    error: unknown,
    context: string,
  ) => void;
  processIncomingMessage: (incoming: IncomingMessage) => Promise<void>;
  processQueuedTurn?: ProcessQueuedTurn;
}): (data: WebSocket.RawData) => Promise<void> {
  const options = makeOptions();
  const writer = params.wire
    ? { ...socket, send: (data: string) => params.wire?.push(data) }
    : socket;
  if (params.wire) params.listener.socket = writer as unknown as WebSocket;
  const connection = openListenerConnection({
    runtime: params.listener,
    connectionId: options.connectionId,
    writer: writer as unknown as WebSocket,
    options,
  });
  markListenerConnectionInitialized(
    params.listener,
    options.connectionId,
    connection,
  );
  setActiveRuntime(params.listener);
  return createListenerMessageHandler({
    runtime: params.listener,
    socket: writer as unknown as WebSocket,
    opts: options,
    processQueuedTurn: params.processQueuedTurn ?? (async () => {}),
    fileCommandSession: { handle: () => false },
    getParsedRuntimeScope: () => null,
    replaySyncStateForRuntime: async () => {},
    getOrCreateScopedRuntime: () => params.runtime,
    handleApprovalResponseInput: async () => false,
    handleChangeDeviceStateInput: async () => false,
    handleAbortMessageInput: async () => false,
    stampInboundUserMessageOtids: (message) => message,
    safeSocketSend: (_target, payload) => {
      params.sent.push(payload);
      return true;
    },
    runDetachedListenerTask: (_name, task) => {
      params.tasks.push(task());
    },
    trackListenerError: params.trackListenerError,
    processIncomingMessage: params.processIncomingMessage as never,
  });
}

function createMessageFrame(
  requestId: string,
  clientMessageId: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      type: "input",
      request_id: requestId,
      runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
      payload: {
        kind: "create_message",
        messages: [
          {
            role: "user",
            content: requestId,
            client_message_id: clientMessageId,
          },
        ],
      },
    }),
  );
}

function teleportContinueFrame(requestId: string, teleportId: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      type: "input",
      request_id: requestId,
      runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
      payload: {
        kind: "teleport_continue",
        teleport_id: teleportId,
        source: { device_id: "away", connection_name: "Away" },
      },
    }),
  );
}

afterEach(() => setActiveRuntime(null));

test("dequeued input remains refill-suppressed until turn ownership", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let dequeuedBatchId: string | undefined;
  const handleMessage = setupRouter({
    listener,
    runtime,
    sent,
    tasks,
    trackListenerError: () => {},
    processIncomingMessage: async () => {
      throw new Error("content must go through the queue");
    },
    processQueuedTurn: async (_incoming, batch) => {
      dequeuedBatchId = batch.batchId;
      started = true;
      await held;
      runtime.dequeuedInputIdentitiesByBatchId.delete(batch.batchId);
    },
  });

  subscribeListenerConnection(listener, "conn-admission", {
    agent_id: "agent-1",
    conversation_id: "conversation-1",
  });
  await handleMessage(createMessageFrame("direct", "cm-direct-started"));
  for (let attempt = 0; !started && attempt < 100; attempt += 1) {
    await Bun.sleep(1);
  }
  expect(started).toBe(true);
  expect(dequeuedBatchId).toBeDefined();
  expect(
    runtime.dequeuedInputIdentitiesByBatchId.get(dequeuedBatchId ?? ""),
  ).toEqual([{ domain: "input", id: "cm-direct-started" }]);
  expect(runtime.queueRuntime.length).toBe(0);

  release();
  await Promise.all(tasks);
  for (
    let attempt = 0;
    runtime.dequeuedInputIdentitiesByBatchId.size > 0 && attempt < 100;
    attempt += 1
  ) {
    await Bun.sleep(1);
  }
  expect(runtime.dequeuedInputIdentitiesByBatchId.size).toBe(0);
});

test("a teleport continuation is not suppressed by a colliding client message id", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const processIncomingMessage = mock(async (_message: IncomingMessage) => {});
  const handleMessage = setupRouter({
    listener,
    runtime,
    sent,
    tasks,
    trackListenerError: () => {},
    processIncomingMessage,
  });
  parkQueueItem(runtime, "parked");

  await handleMessage(createMessageFrame("collide", "teleport:tp-1"));
  await handleMessage(teleportContinueFrame("continue", "tp-1"));
  await handleMessage(createMessageFrame("collide-retry", "teleport:tp-1"));
  await handleMessage(teleportContinueFrame("continue-retry", "tp-1"));
  await Promise.all(tasks);

  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "collide",
      accepted: true,
      disposition: "queued",
    }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "continue",
      accepted: true,
      disposition: "started",
    }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "collide-retry",
      accepted: true,
      disposition: "queued",
    }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "continue-retry",
      accepted: true,
      disposition: "started",
    }),
  );
  expect(processIncomingMessage).toHaveBeenCalledTimes(1);
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(2);
});

test("a queue admission that throws after admission releases its reservation", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const trackListenerError = mock(() => {});
  const handleMessage = setupRouter({
    listener,
    runtime,
    sent,
    tasks,
    trackListenerError,
    processIncomingMessage: async () => {},
  });
  parkQueueItem(runtime, "parked");
  failNextQueueWrite(runtime);

  await handleMessage(createMessageFrame("queue-boom", "cm-queue-boom"));

  expect(trackListenerError).toHaveBeenCalled();
  expect(
    getInputDisposition(runtime, ordinaryInputIdentity("cm-queue-boom")),
  ).toBeUndefined();

  await handleMessage(createMessageFrame("queue-retry", "cm-queue-boom"));
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "queue-retry",
      accepted: true,
      disposition: "queued",
    }),
  );
});

test("a teleport admission that throws after admission releases its reservation", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const trackListenerError = mock(() => {});
  const processIncomingMessage = mock(async (_message: IncomingMessage) => {});
  const handleMessage = setupRouter({
    listener,
    runtime,
    sent,
    tasks,
    trackListenerError,
    processIncomingMessage,
  });
  listener.pendingTeleports = faultyTeleportMap();

  await handleMessage(teleportContinueFrame("tp-boom", "tp-1"));

  expect(trackListenerError).toHaveBeenCalled();
  expect(processIncomingMessage).not.toHaveBeenCalled();
  expect(
    getInputDisposition(runtime, teleportInputIdentity("tp-1")),
  ).toBeUndefined();

  await handleMessage(teleportContinueFrame("tp-retry", "tp-1"));
  await Promise.all(tasks);

  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "tp-retry",
      accepted: true,
      disposition: "started",
    }),
  );
  expect(processIncomingMessage).toHaveBeenCalledTimes(1);
});

test("a blocked admission lane bounds retained frame bytes and frees capacity without delaying another scope", async () => {
  const listener = createRuntime(),
    hold = Promise.withResolvers<void>();
  const bytes = 21 * 1024 * 1024;
  const a = serializeInputAdmission(listener, "a", bytes, () => hold.promise);
  const b = serializeInputAdmission(listener, "a", bytes, async () => {});
  try {
    await expect(
      serializeInputAdmission(listener, "a", 1, async () => {}),
    ).rejects.toThrow("backlog");
    await serializeInputAdmission(listener, "idle", 1, async () => {});
  } finally {
    hold.resolve();
    await Promise.all([a, b]);
  }
  await serializeInputAdmission(listener, "a", bytes, async () => {});
});
