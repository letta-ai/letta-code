import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type WebSocket from "ws";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  TO_SUBSCRIBERS,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import {
  enqueueOutboundFrame,
  getOutboundQueueStats,
  OUTBOUND_QUEUE_LIMITS,
} from "./outbound-wire";
import {
  emitDeviceStatusUpdateIfChanged,
  emitProtocolV2Message,
} from "./protocol-outbound";
import { safeSocketSend } from "./socket-send";
import {
  acknowledgeTurnFinished,
  emitTurnFinished,
  replayPendingTurnFinishedToConnection,
} from "./turn-finished-replay";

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

test.each([false, true])(
  "gated delivery preserves claims and sequence across physical writers (split=%s)",
  async (split) => {
    const directory = mkdtempSync(join(tmpdir(), "listener-wire-"));
    const { listener, control, owner, events } = socketPair(split);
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
      emitTurnFinished(control, owner, {
        type: "turn_finished",
        turn_id: "t1",
        stop_reason: "end_turn",
        terminal_consumer_ids: ["consumer"],
        routing_contexts,
      } as never);
      expect(
        safeSocketSend(
          control,
          { type: "sync_response", runtime: scope, request_id: "later" },
          "sync_response",
          "sync",
        ),
      ).toBe(true);
      emitProtocolV2Message(control, listener, delta, neighbor, TO_SUBSCRIBERS);
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["stream_delta", 1],
      ]);
      release();
      expect(await head.receipts[0]?.settlement).toBe("sent");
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
        idempotency_key: expect.any(String),
        routing_contexts,
      });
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

test.each([false, true])(
  "queued data, control and failure reserves share a connection budget (split=%s)",
  async (split) => {
    const { listener, control, stream, events } = socketPair(split);
    const { TOTAL_BYTES, FRAME_BYTES, CONTROL_RESERVE, FAILURE_RESERVE } =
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
      expect(buffered()).toBeLessThanOrEqual(TOTAL_BYTES);
      return receipt.accepted;
    }
    try {
      for (let i = 0; i < TOTAL_BYTES / FRAME_BYTES - 1; i++) {
        expect(enqueue(stream ?? control, String(i), FRAME_BYTES, false)).toBe(
          true,
        );
      }
      expect(
        enqueue(
          stream ?? control,
          "tail",
          FRAME_BYTES - CONTROL_RESERVE - FAILURE_RESERVE,
          false,
        ),
      ).toBe(true);
      expect(enqueue(stream ?? control, "other", 1, false)).toBe(false);
      expect(enqueue(control, "control", CONTROL_RESERVE, true)).toBe(true);
      expect(enqueue(control, "other", 1, true)).toBe(false);
      expect(enqueue(control, "failure", FAILURE_RESERVE, true, true)).toBe(
        true,
      );
      expect(buffered()).toBe(TOTAL_BYTES);
      expect(enqueue(control, "other", 1, true, true)).toBe(false);
    } finally {
      closeListenerConnection(listener, id);
    }
    expect(await Promise.all(receipts)).toEqual(receipts.map(() => "dropped"));
    expect(buffered()).toBe(0);
    expect(events).toHaveLength(0);
  },
);

test("only the current connection can retire each consumer after reconnect", async () => {
  const first = socketPair(false);
  emitTurnFinished(first.control, first.owner, {
    type: "turn_finished",
    turn_id: "t",
    stop_reason: "end_turn",
    terminal_consumer_ids: ["one", "two"],
  });
  await nextTurn();
  const key = first.events.find(
    (e) => e.type === "turn_finished",
  )?.idempotency_key;
  if (typeof key !== "string") throw new Error("Missing terminal key");
  const { listener } = first;
  acknowledgeTurnFinished(listener, id, first.owner.key, key, "one");
  closeListenerConnection(listener, id);
  const second = socketPair(false, listener);
  acknowledgeTurnFinished(listener, id, second.owner.key, key, "two");
  const replay = () =>
    replayPendingTurnFinishedToConnection(second.control, second.owner, id);
  replay();
  replay();
  await nextTurn();
  expect(second.events.filter((e) => e.type === "turn_finished")).toMatchObject(
    [{ idempotency_key: key }],
  );
  acknowledgeTurnFinished(listener, id, second.owner.key, key, "two");
  replay();
  await nextTurn();
  expect(second.events.filter((e) => e.type === "turn_finished")).toHaveLength(
    1,
  );
  closeListenerConnection(listener, id);
});
