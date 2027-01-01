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
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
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

function messageInput(requestId: string, clientMessageId: string) {
  return {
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
  };
}

function createMessageFrame(
  requestId: string,
  clientMessageId: string,
): Buffer {
  return Buffer.from(JSON.stringify(messageInput(requestId, clientMessageId)));
}

function batchRouter() {
  const listener = createRuntime();
  const scope = { agent_id: "agent-1", conversation_id: "conversation-1" };
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const sent: unknown[] = [];
  const wire: string[] = [];
  const turns: IncomingMessage[] = [];
  const handle = setupRouter({
    listener,
    runtime,
    sent,
    wire,
    tasks: [],
    trackListenerError: (_type, error) => {
      throw error;
    },
    processIncomingMessage: async () => {
      throw new Error("Expected a queued turn");
    },
    processQueuedTurn: async (incoming) => {
      turns.push(incoming);
    },
  });
  subscribeListenerConnection(listener, "conn-admission", scope);
  const batch = (inputs: unknown[]) =>
    handle(
      Buffer.from(
        JSON.stringify({
          type: "input_batch",
          request_id: "batch",
          runtime: scope,
          inputs,
        }),
      ),
    );
  return { runtime, sent, wire, turns, handle, batch };
}

test("one batch produces one turn, separate chat dequeues and independent retry identities", async () => {
  const { runtime, sent, wire, turns, batch } = batchRouter();
  const ids = ["cm-a", "cm-b", "cm-c"];
  const inputs = ids.map((id, i) => messageInput(`r${i}`, id));
  await batch(inputs);
  await runtime.messageQueue;
  expect(sent).toMatchObject([
    {
      type: "input_batch_accepted",
      request_id: "batch",
      results: ids.map((id, i) => ({
        request_id: `r${i}`,
        client_message_id: id,
        accepted: true,
        disposition: "queued",
      })),
    },
  ]);
  expect(turns).toHaveLength(1);
  expect(turns[0]?.messages).toMatchObject(
    ids.map((id) => ({ client_message_id: id, otid: id })),
  );
  expect(turns[0]?.inputIdentities).toEqual(
    ids.map((id) => ({ domain: "input", id })),
  );
  const frames = wire.map((data) => JSON.parse(data));
  expect(
    frames.flatMap((frame) =>
      frame.type === "update_queue" ? frame.removed : [],
    ),
  ).toMatchObject(
    ids.map((id) => ({ client_message_id: id, disposition: "dequeued" })),
  );
  expect(
    frames
      .filter((frame) => frame.delta?.message_type === "user_message")
      .map((frame) => frame.delta.otid),
  ).toEqual(ids);
  await batch([messageInput("retry", "cm-b")]);
  await runtime.messageQueue;
  expect(sent[1]).toMatchObject({
    results: [{ accepted: true, disposition: "started" }],
  });
  expect(turns).toHaveLength(1);
});

test("a malformed, wrong-scope or duplicate input cannot suppress its batch siblings", async () => {
  const { runtime, sent, turns, batch } = batchRouter();
  const first = messageInput("first", "cm-first");
  await batch([
    null,
    first,
    { ...first, runtime: { ...first.runtime, conversation_id: "other" } },
    messageInput("duplicate", "cm-first"),
    { ...first, payload: { ...first.payload, messages: [null] } },
    messageInput("last", "cm-last"),
  ]);
  await runtime.messageQueue;
  expect(sent[0]).toMatchObject({
    results: [
      { accepted: false },
      { accepted: true },
      { accepted: false, client_message_id: "cm-first" },
      { accepted: true, duplicate_owner_live: true },
      { accepted: false },
      { accepted: true },
    ],
  });
  expect(turns).toHaveLength(1);
  expect(turns[0]?.messages).toMatchObject([
    { content: "first" },
    { content: "last" },
  ]);
});

test("an oversized batch cannot bypass the admission backlog limit or block a later retry", async () => {
  const { runtime, sent, batch, turns } = batchRouter();
  const input = messageInput("r", "cm-later");
  await batch(Array(MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE + 1).fill(input));
  expect(sent[0]).toMatchObject({
    type: "input_batch_accepted",
    request_id: "batch",
    retryable: true,
    results: [],
  });
  expect(turns).toHaveLength(0);
  await batch([input]);
  await runtime.messageQueue;
  expect(turns).toHaveLength(1);
});

test("a full queue rejects new single and batched inputs without cancelling accepted work or consuming retry IDs", async () => {
  const { runtime, sent, wire, handle, batch } = batchRouter();
  const blocked = Promise.withResolvers<void>();
  runtime.messageQueue = blocked.promise;
  for (let i = 0; i < 99; i++) parkQueueItem(runtime, String(i));
  await batch([
    messageInput("fits", "cm-fits"),
    messageInput("full", "cm-full"),
    messageInput("dup", "cm-fits"),
  ]);
  await handle(createMessageFrame("single", "cm-single"));
  expect(runtime.queueRuntime.items[0]?.clientMessageId).toBe("cm-0");
  expect(runtime.queueRuntime.items.at(-1)?.clientMessageId).toBe("cm-fits");
  expect(sent[0]).toMatchObject({
    results: [
      { accepted: true },
      { accepted: false, retryable: true },
      { accepted: true },
    ],
  });
  expect(sent[1]).toMatchObject({ accepted: false, retryable: true });
  expect(wire.some((data) => data.includes('"cancelled"'))).toBe(false);
  blocked.resolve();
  await runtime.messageQueue;
  await batch([
    messageInput("retry", "cm-full"),
    messageInput("retry2", "cm-single"),
  ]);
  await runtime.messageQueue;
  expect(sent[2]).toMatchObject({
    results: [
      { accepted: true, disposition: "queued" },
      { accepted: true, disposition: "queued" },
    ],
  });
});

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
