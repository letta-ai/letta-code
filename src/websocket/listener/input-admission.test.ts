import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import { emitQueueUpdateIfOpen } from "@/websocket/listener/queue-update-outbound";
import { serializeInputAdmission } from "@/websocket/listener/state/input-output";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { writeAt } from "@/websocket/listener/state/state-files";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import {
  createAcceptedInputDispositionLedger,
  getInputDisposition,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
  ordinaryInputIdentity,
  rememberInputDisposition,
  reserveInputDisposition,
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

function incoming(clientMessageId: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-1",
    conversationId: "conversation-1",
    messages: [
      {
        role: "user",
        content: clientMessageId,
        client_message_id: clientMessageId,
      },
    ],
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
  expect(restoreDurableQueuedInputs(listener, undefined, [])).toBe(0);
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

test("ordinary and teleport identities never share a ledger key", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );

  rememberInputDisposition(runtime, teleportInputIdentity("tp-1"), "started");
  expect(
    getInputDisposition(runtime, ordinaryInputIdentity("teleport:tp-1")),
  ).toBeUndefined();
  expect(
    getInputDisposition(runtime, ordinaryInputIdentity("tp-1")),
  ).toBeUndefined();
  expect(
    rememberInputDisposition(
      runtime,
      ordinaryInputIdentity("teleport:tp-1"),
      "queued",
    ),
  ).toBe(true);

  expect(getInputDisposition(runtime, teleportInputIdentity("tp-1"))).toBe(
    "started",
  );
  expect(
    getInputDisposition(runtime, ordinaryInputIdentity("teleport:tp-1")),
  ).toBe("queued");
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(2);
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

test("a queued stable ID survives a throwing status callback without replay", async () => {
  const listener = createRuntime();
  setActiveRuntime(listener);
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  parkQueueItem(runtime, "parked");
  const options: StartListenerOptions = {
    ...makeOptions(),
    onStatusChange: () => {
      throw new Error("hostile queued status callback");
    },
  };
  const acknowledgements: Array<{
    accepted: boolean;
    disposition?: "started" | "queued";
    duplicate?: boolean;
    mayRecreateOwner?: () => boolean;
  }> = [];
  const processQueuedTurn = mock(async () => {});
  const dispatch = (): void =>
    dispatchInboundMessageWhenReady({
      listener,
      runtime,
      incoming: incoming("cm-queued-status-boom"),
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send: () => {},
      },
      options,
      processQueuedTurn,
      processIncomingMessage: async () => {},
      trackListenerError: () => {},
      onInputAccepted: (ack) => acknowledgements.push(ack),
    });

  dispatch();
  await runtime.messageQueue;
  await runtime.messageQueue;

  expect(acknowledgements).toEqual([{ accepted: true, disposition: "queued" }]);
  expect(processQueuedTurn).toHaveBeenCalledTimes(1);
  expect(runtime.queueRuntime.length).toBe(0);
  expect(
    getInputDisposition(
      runtime,
      ordinaryInputIdentity("cm-queued-status-boom"),
    ),
  ).toBe("started");

  dispatch();
  await runtime.messageQueue;

  expect(acknowledgements).toEqual([
    { accepted: true, disposition: "queued" },
    {
      accepted: true,
      disposition: "started",
      duplicate: true,
      mayRecreateOwner: expect.any(Function),
    },
  ]);
  expect(processQueuedTurn).toHaveBeenCalledTimes(1);
  expect(listener.acceptedInputDispositionLedger.entries.size).toBe(1);

  parkQueueItem(runtime, "follow-up-parked");
  dispatchInboundMessageWhenReady({
    listener,
    runtime,
    incoming: incoming("cm-queued-status-follow-up"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn,
    processIncomingMessage: async () => {},
    trackListenerError: () => {},
    onInputAccepted: (ack) => acknowledgements.push(ack),
  });
  await runtime.messageQueue;
  await runtime.messageQueue;

  expect(processQueuedTurn).toHaveBeenCalledTimes(2);
  expect(runtime.queueRuntime.length).toBe(0);
  expect(acknowledgements.at(-1)).toEqual({
    accepted: true,
    disposition: "queued",
  });

  parkQueueItem(runtime, "catch-path-parked");
  const failingQueuedTurn = mock(async () => {
    throw new Error("queued turn failed");
  });
  dispatchInboundMessageWhenReady({
    listener,
    runtime,
    incoming: incoming("cm-queued-status-catch"),
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    },
    options,
    processQueuedTurn: failingQueuedTurn,
    processIncomingMessage: async () => {},
    trackListenerError: () => {},
    onInputAccepted: (ack) => acknowledgements.push(ack),
  });
  await expect(runtime.messageQueue).resolves.toBeUndefined();
  await expect(runtime.messageQueue).resolves.toBeUndefined();
  expect(failingQueuedTurn).toHaveBeenCalledTimes(1);
  expect(runtime.queueRuntime.length).toBe(0);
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

for (const [kind, frame] of [
  ["message", createMessageFrame],
  ["teleport", teleportContinueFrame],
] as const) {
  test(`${kind} rejection reports the durable store error`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "input-admission-"));
    try {
      const path = join(directory, "ledger.json");
      writeFileSync(path, "");
      truncateSync(path, MAX_INPUT_DISPOSITION_STORE_BYTES + 1);
      const listener = createRuntime();
      listener.acceptedInputDispositionLedger =
        createAcceptedInputDispositionLedger({ persistentPath: path });
      const runtime = getOrCreateScopedRuntime(
        listener,
        "agent-1",
        "conversation-1",
      );
      const sent: unknown[] = [];
      const processIncomingMessage = mock(async () => {});
      const handleMessage = setupRouter({
        listener,
        runtime,
        sent,
        tasks: [],
        trackListenerError: () => {},
        processIncomingMessage,
      });

      await handleMessage(frame("store-error", "input-1"));

      expect(sent).toContainEqual(
        expect.objectContaining({
          request_id: "store-error",
          accepted: false,
          error:
            "Input ledger unavailable: Accepted-input disposition store exceeds its size limit",
        }),
      );
      expect(JSON.stringify(sent)).not.toContain("at capacity");
      expect(processIncomingMessage).not.toHaveBeenCalled();
      expect(runtime.queueRuntime.length).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`${kind} held reservation still reports capacity`, async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conversation-1",
    );
    const identity =
      kind === "message"
        ? ordinaryInputIdentity("input-1")
        : teleportInputIdentity("input-1");
    expect(reserveInputDisposition(runtime, identity).kind).toBe("reserved");
    const sent: unknown[] = [];
    const handleMessage = setupRouter({
      listener,
      runtime,
      sent,
      tasks: [],
      trackListenerError: () => {},
      processIncomingMessage: async () => {},
    });

    await handleMessage(frame("held", "input-1"));

    expect(sent).toContainEqual(
      expect.objectContaining({
        request_id: "held",
        accepted: false,
        error: "Stable input ledger is at capacity",
      }),
    );
  });
}

test.each(["direct", "chain"])(
  "%s G1 waits for its committed input and late consumer before acknowledging",
  async (route) => {
    const root = await mkdtemp(join(tmpdir(), "input-journal-gate-"));
    let reached = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const store = await ListenerStateStore.open({
      configRoot: root,
      serverUrl: "fixture",
      io: {
        sync: async (f) => {
          reached.resolve();
          await release.promise;
          await f.sync();
        },
      },
    });
    try {
      const listener = createRuntime();
      listener.acceptedInputDispositionLedger =
        createAcceptedInputDispositionLedger({
          persistentPath: join(root, "inputs.json"),
        });
      const journal = await JournalInputLedger.attach(
        store,
        listener.acceptedInputDispositionLedger,
      );
      const runtime = getOrCreateScopedRuntime(
        listener,
        "agent-1",
        "conversation-1",
      );
      runtime.queueRuntime.pause();
      const sent: unknown[] = [];
      const router = setupRouter({
        listener,
        runtime,
        sent,
        tasks: [],
        trackListenerError: () => {},
        processIncomingMessage: async () => {},
      });
      const frame = JSON.parse(
        createMessageFrame("first", "stable").toString(),
      );
      const dispatch = (id: string, consumer: string) => {
        if (route === "direct")
          return router(
            Buffer.from(
              JSON.stringify({
                ...frame,
                request_id: id,
                terminal_consumer_id: consumer,
              }),
            ),
          );
        dispatchInboundMessageWhenReady({
          listener,
          runtime,
          incoming: { ...incoming("stable"), terminalConsumerIds: [consumer] },
          socket: socket as never,
          options: makeOptions(),
          processQueuedTurn: async () => {},
          processIncomingMessage: async () => {},
          trackListenerError: () => {},
          onInputAccepted: (result) => {
            result.mayRecreateOwner?.();
            sent.push({
              type: "input_accepted",
              accepted: result.accepted,
              request_id: id,
            });
          },
        });
        return runtime.messageQueue;
      };
      const first = dispatch("first", "one");
      await reached.promise;
      expect(sent).toHaveLength(0);
      release.resolve();
      await first;
      expect(sent).toContainEqual(
        expect.objectContaining({ request_id: "first", accepted: true }),
      );
      reached = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      const retry = dispatch("retry", "two");
      await reached.promise;
      expect(sent).toHaveLength(1);
      release.resolve();
      await retry;
      expect(sent).toContainEqual(
        expect.objectContaining({ request_id: "retry", accepted: true }),
      );
      await store.durable(store.scopeTicket(runtime.key));
      const rows = Object.values(journal.snapshot().entries);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.queuedInput?.incoming.terminalConsumerIds).toEqual([
        "one",
        "two",
      ]);
    } finally {
      release.resolve();
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  "committed",
  "write failure",
  "lease handoff",
  "cancellation handoff",
] as const)(
  "remove_queue_item fences the reply and removal event after %s",
  async (outcome) => {
    const handoff = outcome.endsWith("handoff");
    const root = await mkdtemp(join(tmpdir(), "remove-input-gate-"));
    let block = false;
    const reached = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();
    const resumeOutput = Promise.withResolvers<void>();
    const store = await ListenerStateStore.open({
      configRoot: root,
      serverUrl: "fixture",
      io: {
        write: async (file, bytes, offset) => {
          if (block) {
            reached.resolve();
            await release.promise;
            if (outcome === "write failure")
              throw new Error("injected failed deletion");
          }
          await writeAt(file, bytes, offset);
        },
      },
    });
    const listener = createRuntime();
    listener.acceptedInputDispositionLedger =
      createAcceptedInputDispositionLedger({
        persistentPath: join(root, "inputs.json"),
      });
    const pump = Promise.withResolvers<void>();
    const runtime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conversation-1",
    );
    runtime.messageQueue = pump.promise;
    try {
      await JournalInputLedger.attach(
        store,
        listener.acceptedInputDispositionLedger,
      );
      const sent: unknown[] = [],
        wire: string[] = [];
      const router = setupRouter({
        listener,
        runtime,
        sent,
        wire,
        tasks: [],
        trackListenerError: () => {},
        processIncomingMessage: async () => {},
      });
      const scope = { agent_id: "agent-1", conversation_id: "conversation-1" };
      subscribeListenerConnection(listener, "conn-admission", scope);
      await router(createMessageFrame("enqueue", "to-remove"));
      const item = runtime.queueRuntime.peek()[0];
      if (!item) throw new Error("Missing queued item");
      sent.length = 0;
      wire.length = 0;
      const removal = () =>
        wire.some((frame) =>
          JSON.parse(frame).removed?.some(
            (entry: { client_message_id: string }) =>
              entry.client_message_id === "to-remove",
          ),
        );
      const published = Promise.withResolvers<void>();
      const record = wire.push.bind(wire);
      wire.push = (...frames) => {
        const length = record(...frames);
        if (removal()) published.resolve();
        return length;
      };
      if (outcome === "cancellation handoff") {
        const cancel = runtime.queueRuntime.cancelItems.bind(
          runtime.queueRuntime,
        );
        runtime.queueRuntime.cancelItems = async (ids) => {
          const result = await cancel(ids);
          await resumeOutput.promise;
          return result;
        };
      }
      if (handoff) {
        const durable = store.durable.bind(store);
        store.durable = async (ticket) => {
          await durable(ticket);
          committed.resolve();
          await resumeOutput.promise;
        };
      }
      block = true;
      const requested = router(
        Buffer.from(
          JSON.stringify({
            type: "remove_queue_item",
            request_id: "removed",
            runtime: scope,
            item_id: item.id,
          }),
        ),
      );
      await reached.promise;
      emitQueueUpdateIfOpen(listener, scope);
      await Promise.resolve();
      expect(wire).toHaveLength(0);
      expect(sent).toHaveLength(0);
      release.resolve();
      if (handoff) await committed.promise;
      else {
        await requested.catch(() => {});
        if (outcome === "committed") await published.promise;
      }
      await store.close().catch(() => {});
      const next = await ListenerStateStore.open({
        configRoot: root,
        serverUrl: "fixture",
      });
      try {
        if (handoff) {
          expect(next.lease.owner.epoch).toBeGreaterThan(
            store.lease.owner.epoch,
          );
          await JournalInputLedger.attach(
            next,
            listener.acceptedInputDispositionLedger,
          );
          resumeOutput.resolve();
          await requested.catch(() => {});
          expect(sent).toHaveLength(0);
        }
        expect(
          sent.some((frame) => (frame as { success?: boolean }).success),
        ).toBe(outcome === "committed");
        expect(removal()).toBe(outcome === "committed");
        expect([...next.scope("inputs", runtime.key)]).toHaveLength(
          outcome === "write failure" ? 1 : 0,
        );
      } finally {
        await next.close();
      }
    } finally {
      listener.intentionallyClosed = true;
      pump.resolve();
      release.resolve();
      resumeOutput.resolve();
      await runtime.messageQueue;
      await store.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("the queue processor starts only after the queued-to-started transition is durable", async () => {
  const root = await mkdtemp(join(tmpdir(), "started-gate-"));
  const entered = Promise.withResolvers<void>(),
    sync = Promise.withResolvers<void>(),
    pump = Promise.withResolvers<void>();
  let block = false;
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "test",
    io: {
      sync: async (file) => {
        if (block) {
          entered.resolve();
          await sync.promise;
        }
        await file.sync();
      },
    },
  });
  const listener = createRuntime();
  listener.acceptedInputDispositionLedger =
    createAcceptedInputDispositionLedger({
      persistentPath: join(root, "inputs.json"),
    });
  await JournalInputLedger.attach(
    store,
    listener.acceptedInputDispositionLedger,
  );
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  runtime.messageQueue = pump.promise;
  const processTurn = mock(async () => {});
  try {
    const router = setupRouter({
      listener,
      runtime,
      sent: [],
      tasks: [],
      trackListenerError: () => {},
      processIncomingMessage: async () => {},
      processQueuedTurn: processTurn,
    });
    subscribeListenerConnection(listener, "conn-admission", {
      agent_id: "agent-1",
      conversation_id: "conversation-1",
    });
    await router(createMessageFrame("enqueue", "consume"));
    block = true;
    pump.resolve();
    await entered.promise;
    expect(processTurn).not.toHaveBeenCalled();
    sync.resolve();
    await runtime.messageQueue;
    expect(processTurn).toHaveBeenCalledTimes(1);
  } finally {
    sync.resolve();
    pump.resolve();
    await runtime.messageQueue;
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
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
