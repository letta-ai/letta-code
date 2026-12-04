import { expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type WebSocket from "ws";
import {
  settleTurnOutput,
  turnRuleDirectory,
} from "@/test-utils/listener-journal";
import { handleQueueCommand } from "./commands/queue";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  suspendListenerConnection,
  TO_SUBSCRIBERS,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { getParsedRuntimeScope } from "./inbound-runtime-scope";
import {
  createAcceptedInputDispositionLedger,
  rememberInputDisposition,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import {
  awaitOrderedOutboundDeliveries,
  type OutboundMessageDelivery,
} from "./outbound-delivery";
import {
  enqueueOutboundFrame,
  getOutboundQueueStats,
  OUTBOUND_QUEUE_LIMITS,
} from "./outbound-wire";
import {
  emitDequeuedUserMessage,
  emitDeviceStatusUpdateIfChanged,
  emitProtocolV2Message,
} from "./protocol-outbound";
import { getActiveRuntime, setActiveRuntime } from "./runtime";
import { safeSocketSend } from "./socket-send";
import { JournalInputLedger } from "./state/journal-input-ledger";
import { ListenerStateStore } from "./state/listener-state-store";
import {
  acknowledgeTurnFinished,
  createTurnFinishedStore,
  emitDurableTurnFinished,
  prepareTurnFinished,
  replayPendingTurnFinishedToConnection,
} from "./turn-finished-replay";

import { wireScopeKey } from "./wire-payload";

const id = "conn-owner";
const scope = { agent_id: "agent-a", conversation_id: "conv-a" };
const neighbor = { agent_id: "agent-b", conversation_id: "conv-b" };
const options = {
  connectionId: id,
  wsUrl: "ws://example.test",
  deviceId: "device",
  connectionName: "test",
  onConnected() {},
  onDisconnected() {},
  onError() {},
};
const delta = {
  type: "stream_delta",
  delta: {
    type: "message",
    id: "delta-1",
    date: new Date(0).toISOString(),
    message_type: "assistant_message",
    content: "partial",
  },
} as const;

type WireEvent = {
  writer: string;
  type: string;
  event_seq: number;
  idempotency_key?: string;
  routing_contexts?: unknown;
};

function socketPair(split: boolean, listener = createRuntime()) {
  const events: WireEvent[] = [];
  function writer(name: string) {
    return Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      send(raw: string) {
        events.push({ writer: name, ...JSON.parse(raw) });
      },
    });
  }
  const controlWriter = writer("control");
  const streamWriter = split ? writer("stream") : undefined;
  const control = controlWriter as unknown as WebSocket;
  const stream = streamWriter as unknown as WebSocket | undefined;
  openListenerConnection({
    runtime: listener,
    connectionId: id,
    writer: control,
    streamWriter: stream,
    options,
  });
  markListenerConnectionInitialized(listener, id);
  for (const target of [scope, neighbor])
    subscribeListenerConnection(listener, id, target);
  const owner = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  owner.activeConnectionId = id;
  return {
    listener,
    control,
    controlWriter,
    stream,
    streamWriter,
    owner,
    events,
  };
}

test("backpressure cannot deliver a committed queue removal after lease release", async () => {
  const directory = mkdtempSync(join(tmpdir(), "listener-wire-lease-"));
  const state = await ListenerStateStore.open({
    configRoot: directory,
    serverUrl: "fixture",
  });
  const { listener, control, controlWriter, owner, events } = socketPair(false);
  listener.socket = control;
  try {
    const ledger = createAcceptedInputDispositionLedger({
      persistentPath: join(directory, "inputs.json"),
    });
    listener.acceptedInputDispositionLedger = ledger;
    await JournalInputLedger.attach(state, ledger);
    const identity = { domain: "input" as const, id: "to-remove" };
    const incoming = {
      type: "message" as const,
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      messages: [
        {
          role: "user" as const,
          content: "queued",
          client_message_id: identity.id,
        },
      ],
    };
    expect(
      rememberInputDisposition(owner, identity, "queued", { incoming }),
    ).toBe(true);
    expect(enqueueInboundUserMessage(owner, incoming)).toBe(true);
    const [item] = owner.queueRuntime.peek();
    if (!item) throw new Error("Missing queued input");
    await state.durable(state.scopeTicket(owner.key));
    await nextTurn();
    events.length = 0;
    controlWriter.bufferedAmount =
      OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    await handleQueueCommand(
      {
        type: "remove_queue_item",
        runtime: scope,
        item_id: item.id,
        request_id: "remove",
      },
      {
        listener,
        socket: control,
        opts: options,
        processQueuedTurn: async () => {},
        getOrCreateScopedRuntime,
        safeSocketSend,
      },
    );
    expect([...state.scope("inputs", owner.key)]).toHaveLength(0);
    expect(getOutboundQueueStats(control).queuedFrames).toBeGreaterThanOrEqual(
      2,
    );
    expect(events).toBeEmpty();
    await state.close();
    controlWriter.bufferedAmount = 0;
    safeSocketSend(control, { type: "ping" }, "ping", "ping");
    expect(events.map((event) => event.type)).toEqual(["ping"]);
    expect(getOutboundQueueStats(control).queuedFrames).toBe(0);
  } finally {
    closeListenerConnection(listener, id);
    await state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a backlogged display echo cannot abort the turn that owns the input", () => {
  const { owner, control, events } = socketPair(false);
  const lease = owner.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const backlog = enqueueOutboundFrame(control, {
    typeLabel: "backlog",
    frameClass: "critical",
    scope: wireScopeKey(scope),
    bytes: OUTBOUND_QUEUE_LIMITS.SCOPE_BYTES,
    ready: new Promise<void>(() => {}),
    build: () => null,
  });
  try {
    expect(backlog.accepted).toBe(true);
    emitDequeuedUserMessage(
      control,
      owner,
      {
        type: "message",
        agentId: scope.agent_id,
        conversationId: scope.conversation_id,
        messages: [{ role: "user", content: "x".repeat(5 * 1024 * 1024) }],
      },
      { batchId: "large", items: [], mergedCount: 1, queueLenAfter: 0 },
    );
  } finally {
    backlog.cancel();
  }
  expect(events).toHaveLength(0);
  expect(lease.signal.aborted).toBe(false);
});

test.each([false, true])(
  "gated delivery preserves claims and sequence across physical writers (split=%s)",
  async (split) => {
    const directory = mkdtempSync(join(tmpdir(), "listener-wire-"));
    const { listener, control, owner, events } = socketPair(split);
    const store = createTurnFinishedStore(turnRuleDirectory(directory));
    let release!: () => void;
    const ready = new Promise<void>((r) => {
      release = r;
    });
    const routing_contexts = [
      {
        client_message_id: "msg-1",
        routing_context: {
          controller: "session",
          value: { opaque: ["original"] },
        },
      },
    ];
    try {
      const head = emitProtocolV2Message(
        control,
        owner,
        delta,
        scope,
        TO_SUBSCRIBERS,
        true,
        { ready },
      );
      emitDurableTurnFinished(
        control,
        owner,
        {
          type: "turn_finished",
          turn_id: "t1",
          stop_reason: "end_turn",
          terminal_consumer_ids: ["consumer"],
          routing_contexts,
        } as never,
        TO_SUBSCRIBERS,
        store,
      );
      expect(
        safeSocketSend(
          control,
          { type: "sync_response", runtime: scope, request_id: "later" },
          "sync_response",
          "sync",
        ),
      ).toBe(true);
      emitProtocolV2Message(control, listener, delta, neighbor, TO_SUBSCRIBERS);
      const before = store.read(scope.agent_id, scope.conversation_id)
        ?.terminals[0];
      expect(before).toBeDefined();
      if (listener.acceptedInputDispositionLedger.journal)
        expect(before?.claim?.connectionId).toBe(id);
      else expect(before?.claim).toBeUndefined();
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["stream_delta", 1],
      ]);
      release();
      expect(await head.receipts[0]?.settlement).toBe("sent");
      await settleTurnOutput(owner);
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["stream_delta", 1],
        ["stream_delta", 2],
        ["turn_finished", 3],
        ["sync_response", 4],
      ]);
      expect(events.slice(0, 2).map((e) => e.writer)).toEqual(
        split ? ["stream", "stream"] : ["control", "control"],
      );
      expect(events[2]).toMatchObject({
        writer: "control",
        idempotency_key: before?.id,
        routing_contexts,
      });
      expect(
        store.read(scope.agent_id, scope.conversation_id)?.terminals[0]?.claim
          ?.connectionId,
      ).toBe(id);
    } finally {
      release();
      closeListenerConnection(listener, id);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test.each([false, true])(
  "a permanently gated head holds only its own scope until close (split=%s)",
  async (split) => {
    const { listener, control, stream, events } = socketPair(split);
    const head = emitProtocolV2Message(
      control,
      listener,
      delta,
      scope,
      TO_SUBSCRIBERS,
      true,
      {
        ready: new Promise<void>(() => {}),
      },
    );
    try {
      expect(
        safeSocketSend(
          control,
          { type: "sync_response", runtime: scope },
          "sync",
          "sync",
        ),
      ).toBe(true);
      expect(safeSocketSend(control, { type: "ping" }, "ping", "ping")).toBe(
        true,
      );
      const healthy = emitProtocolV2Message(
        control,
        listener,
        delta,
        neighbor,
        TO_SUBSCRIBERS,
      );
      await expect(healthy.receipts[0]?.settlement).resolves.toBe("sent");
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["ping", 1],
        ["stream_delta", 2],
      ]);
      expect(
        getOutboundQueueStats(control).queuedFrames +
          (stream ? getOutboundQueueStats(stream).queuedFrames : 0),
      ).toBe(2);
    } finally {
      closeListenerConnection(listener, id);
    }
    await expect(head.receipts[0]?.settlement).resolves.toBe("dropped");
    expect(events).toHaveLength(2);
  },
);

test.each([false, true])(
  "a rejected gate requests a full sync for only its failed scope (split=%s)",
  async (split) => {
    const { listener, control, events } = socketPair(split);
    try {
      for (const target of [scope, neighbor]) {
        expect(emitDeviceStatusUpdateIfChanged(control, listener, target)).toBe(
          true,
        );
        expect(emitDeviceStatusUpdateIfChanged(control, listener, target)).toBe(
          false,
        );
      }
      events.length = 0;
      const observed: string[] = [];
      listener.streamObservers = new Set([
        (event) => observed.push(event.type),
      ]);
      const failed = emitProtocolV2Message(
        control,
        listener,
        delta,
        scope,
        TO_SUBSCRIBERS,
        true,
        {
          ready: Promise.reject(new Error("commit failed")),
        },
      );
      await expect(failed.receipts[0]?.settlement).resolves.toBe("dropped");
      expect(observed).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "stream_delta",
        runtime: scope,
        delta: {
          message_type: "loop_error",
          message: expect.stringContaining("Sync"),
        },
      });
      expect(emitDeviceStatusUpdateIfChanged(control, listener, neighbor)).toBe(
        false,
      );
      expect(emitDeviceStatusUpdateIfChanged(control, listener, scope)).toBe(
        true,
      );
      expect(emitDeviceStatusUpdateIfChanged(control, listener, scope)).toBe(
        false,
      );
    } finally {
      closeListenerConnection(listener, id);
    }
  },
);

test("a definite socket drop releases the terminal claim and concurrent replays hand each key off once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "listener-wire-"));
  const store = createTurnFinishedStore(turnRuleDirectory(directory));
  const first = socketPair(true);
  const { listener, owner } = first;
  const terminal = (turnId: string) => ({
    type: "turn_finished" as const,
    turn_id: turnId,
    stop_reason: "end_turn" as const,
    terminal_consumer_ids: ["consumer"],
  });
  const persisted = () =>
    store.read(scope.agent_id, scope.conversation_id)?.terminals ?? [];
  try {
    let claimAtWrite: string | undefined;
    first.controlWriter.send = () => {
      claimAtWrite = persisted()[0]?.claim?.connectionId;
      throw new Error("closed before write");
    };
    emitDurableTurnFinished(
      first.control,
      owner,
      terminal("one"),
      TO_SUBSCRIBERS,
      store,
    );
    await settleTurnOutput(owner);
    expect(claimAtWrite).toBe(id);
    expect(first.events).toHaveLength(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(persisted()[0]?.claim).toBeUndefined();
    prepareTurnFinished(owner, terminal("two"), store);
    const keys = persisted().map((item) => item.id);
    expect(keys).toHaveLength(2);
    suspendListenerConnection(listener, id);
    const replacement = socketPair(true, listener);
    replacement.controlWriter.bufferedAmount =
      OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    const replay = () =>
      replayPendingTurnFinishedToConnection(
        replacement.control,
        owner,
        id,
        store,
      );
    await Promise.all([
      Promise.resolve().then(replay),
      Promise.resolve().then(replay),
    ]);
    expect(getOutboundQueueStats(replacement.control).queuedFrames).toBe(2);
    await settleTurnOutput(owner);
    replacement.controlWriter.bufferedAmount = 0;
    safeSocketSend(replacement.control, { type: "ping" }, "ping", "ping");
    expect(
      replacement.events
        .filter((event) => event.type === "turn_finished")
        .map((event) => event.idempotency_key),
    ).toEqual(keys);
    expect(persisted().map((item) => item.claim?.connectionId)).toEqual([
      id,
      id,
    ]);
    expect(replacement.events.map((event) => event.event_seq)).toEqual([
      2, 3, 4,
    ]);
  } finally {
    closeListenerConnection(listener, id);
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "freeing one of eight gated scopes immediately wakes the ninth scope (split=%s)",
  async (split) => {
    const { listener, control, stream, events } = socketPair(split);
    const { SCOPE_BYTES, CONTROL_RESERVE, FAILURE_RESERVE } =
      OUTBOUND_QUEUE_LIMITS;
    const gate = Promise.withResolvers<void>();
    const frame = {
      typeLabel: "data",
      frameClass: "critical" as const,
      bytes: SCOPE_BYTES,
      build: () => ({ payload: '{"type":"data"}', perfKey: "data" }),
    };
    jest.useFakeTimers();
    try {
      const held = Array.from({ length: 8 }, (_, i) =>
        enqueueOutboundFrame(stream ?? control, {
          ...frame,
          scope: `held-${i}`,
          bytes:
            i === 7
              ? SCOPE_BYTES - CONTROL_RESERVE - FAILURE_RESERVE
              : SCOPE_BYTES,
          ready: gate.promise,
        }),
      );
      expect(held.every((receipt) => receipt.accepted)).toBe(true);
      const ninth = { ...frame, scope: "waiting" };
      function send(): OutboundMessageDelivery {
        return {
          receipts: [
            { ...enqueueOutboundFrame(control, ninth), connectionId: id },
          ],
          replayTo: send,
        };
      }
      const first = send();
      expect(await first.receipts[0]?.settlement).toBe("dropped");
      const work = awaitOrderedOutboundDeliveries({
        deliveries: [first],
        getOwnerId: () => id,
        shouldInterrupt: () => false,
      });
      await nextTurn();
      jest.advanceTimersByTime(4999);
      expect(events).toBeEmpty();
      held[0]?.cancel();
      await nextTurn();
      expect(events).toHaveLength(1);
      expect(await work).toBe("sent");
    } finally {
      closeListenerConnection(listener, id);
      gate.resolve();
      jest.useRealTimers();
    }
  },
);

test.each([false, true])(
  "queued data, control and failure reserves share a 32 MiB connection budget (split=%s)",
  async (split) => {
    const { listener, control, stream, events } = socketPair(split);
    const { TOTAL_BYTES, SCOPE_BYTES, CONTROL_RESERVE, FAILURE_RESERVE } =
      OUTBOUND_QUEUE_LIMITS;
    const gate = new Promise<void>(() => {});
    const receipts: Promise<"sent" | "dropped">[] = [];
    const buffered = () =>
      getOutboundQueueStats(control).queuedBytes +
      (stream ? getOutboundQueueStats(stream).queuedBytes : 0);
    function enqueue(
      writer: WebSocket,
      scope: string,
      bytes: number,
      control: boolean,
      failure = false,
    ) {
      const receipt = enqueueOutboundFrame(writer, {
        scope,
        bytes,
        control,
        failure,
        ready: gate,
        typeLabel: "pending",
        frameClass: "critical",
        build: () => {
          throw new Error("unresolved gate");
        },
      });
      receipts.push(receipt.settlement);
      expect(buffered()).toBeLessThanOrEqual(32 * 1024 * 1024);
      return receipt.accepted;
    }
    try {
      for (let i = 0; i < TOTAL_BYTES / SCOPE_BYTES; i++) {
        const key = String(i);
        expect(
          enqueue(
            stream ?? control,
            key,
            SCOPE_BYTES - CONTROL_RESERVE - FAILURE_RESERVE,
            false,
          ),
        ).toBe(true);
        expect(enqueue(control, key, CONTROL_RESERVE, true)).toBe(true);
        expect(enqueue(control, key, FAILURE_RESERVE, true, true)).toBe(true);
        expect(
          enqueue(
            control,
            key,
            CONTROL_RESERVE + FAILURE_RESERVE + 1,
            true,
            true,
          ),
        ).toBe(false);
      }
      expect(buffered()).toBe(32 * 1024 * 1024);
      expect(enqueue(control, "other", 1, true, true)).toBe(false);
    } finally {
      closeListenerConnection(listener, id);
    }
    expect(await Promise.all(receipts)).toEqual(receipts.map(() => "dropped"));
    expect(buffered()).toBe(0);
    expect(events).toHaveLength(0);
  },
);

test("withholding a terminal ACK leaves healthy input_accepted p99 unchanged on a reading relay", async () => {
  async function trial(withhold: boolean) {
    const { listener, control, controlWriter, owner, events } =
      socketPair(false);
    const directory = mkdtempSync(join(tmpdir(), "listener-latency-"));
    const store = createTurnFinishedStore(turnRuleDirectory(directory));
    const previous = getActiveRuntime();
    const requests = new Map<string, number>();
    const latencies: number[] = [];
    const healthy = Array.from({ length: 4 }, (_, i) => ({
      agent_id: "healthy",
      conversation_id: String(i),
    }));
    const busyDelta = {
      ...delta,
      delta: { ...delta.delta, content: "x".repeat(8192) },
    };
    let relayMs = 0;
    const record = controlWriter.send;
    controlWriter.send = (raw) => {
      relayMs += Buffer.byteLength(raw) / ((4 * 1024 * 1024) / 1000);
      record(raw);
      const message = JSON.parse(raw);
      if (message.type === "input_accepted") {
        expect(message.accepted).toBe(true);
        expect(message.disposition).toBe("queued");
        const start = requests.get(message.request_id);
        if (start === undefined)
          throw new Error("Unexpected admission response");
        latencies.push(relayMs - start);
        requests.delete(message.request_id);
      }
    };
    try {
      setActiveRuntime(listener);
      listener.acceptedInputDispositionLedger =
        createAcceptedInputDispositionLedger({ persistentPath: null });
      for (const target of healthy) {
        subscribeListenerConnection(listener, id, target);
        getOrCreateScopedRuntime(
          listener,
          target.agent_id,
          target.conversation_id,
        ).queueRuntime.pause();
      }
      emitDurableTurnFinished(
        control,
        owner,
        {
          type: "turn_finished",
          turn_id: "busy",
          stop_reason: "end_turn",
          terminal_consumer_ids: ["consumer"],
        },
        TO_SUBSCRIBERS,
        store,
      );
      const terminalKey = events[0]?.idempotency_key;
      if (!terminalKey) throw new Error("Missing terminal key on the relay");
      if (!withhold) {
        expect(
          acknowledgeTurnFinished({
            runtime: owner,
            connectionId: id,
            idempotencyKey: terminalKey,
            consumerId: "consumer",
            store,
          }),
        ).toBe(true);
      }
      const handle = createListenerMessageHandler({
        runtime: listener,
        socket: control,
        opts: options,
        getParsedRuntimeScope,
        getOrCreateScopedRuntime,
        safeSocketSend,
        stampInboundUserMessageOtids: (input) => input,
        processQueuedTurn: async () => {},
        processIncomingMessage: async () => {},
        fileCommandSession: { handle: () => false },
        replaySyncStateForRuntime: async () => {},
        handleApprovalResponseInput: async () => false,
        handleChangeDeviceStateInput: async () => false,
        handleAbortMessageInput: async () => false,
        runDetachedListenerTask: (_name, task) => void task(),
        trackListenerError: (_type, error) => {
          throw error;
        },
      });
      for (let batch = 0; batch < 25; batch++) {
        controlWriter.bufferedAmount =
          OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
        const sent = Array.from(
          { length: 16 },
          () =>
            emitProtocolV2Message(
              control,
              listener,
              busyDelta,
              scope,
              TO_SUBSCRIBERS,
            ).receipts[0]?.settlement,
        );
        await Promise.all(
          healthy.map((target) => {
            const requestId = `input-${batch}-${target.conversation_id}`;
            requests.set(requestId, relayMs);
            return handle(
              Buffer.from(
                JSON.stringify({
                  type: "input",
                  runtime: target,
                  request_id: requestId,
                  payload: {
                    kind: "create_message",
                    messages: [
                      {
                        role: "user",
                        content: "hi",
                        client_message_id: requestId,
                      },
                    ],
                  },
                }),
              ),
            );
          }),
        );
        relayMs += 5;
        controlWriter.bufferedAmount = 0;
        safeSocketSend(control, { type: "ping" }, "ping", "ping");
        expect(await Promise.all(sent)).toEqual(sent.map(() => "sent"));
        expect(requests.size).toBe(0);
      }
      const pending =
        store.read(scope.agent_id, scope.conversation_id)?.terminals ?? [];
      expect(pending.map((item) => item.id)).toEqual(
        withhold ? [terminalKey] : [],
      );
      expect(latencies).toHaveLength(100);
      return latencies.sort((a, b) => a - b)[98] ?? Number.POSITIVE_INFINITY;
    } finally {
      closeListenerConnection(listener, id);
      control.emit("close");
      setActiveRuntime(previous);
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const acknowledged = await trial(false);
  const withheld = await trial(true);
  expect(acknowledged).toBeLessThan(15);
  expect(withheld).toBeCloseTo(acknowledged, 2);
});
