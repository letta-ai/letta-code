import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { emitProtocolV2Message } from "./protocol-outbound";
import { safeSocketSend } from "./socket-send";
import {
  createTurnFinishedStore,
  emitDurableTurnFinished,
} from "./turn-finished-replay";

test.each([false, true])(
  "gated delivery preserves claims and sequence across physical writers (split=%s)",
  async (split) => {
    const directory = mkdtempSync(join(tmpdir(), "listener-wire-"));
    const events: {
      writer: string;
      type: string;
      event_seq?: number;
      idempotency_key?: string;
      routing_contexts?: unknown;
    }[] = [];
    const writer = (name: string) =>
      ({
        readyState: 1,
        bufferedAmount: 0,
        send: (raw: string) =>
          events.push({ writer: name, ...JSON.parse(raw) }),
      }) as unknown as WebSocket;
    const control = writer("control");
    const stream = split ? writer("stream") : undefined;
    const listener = createRuntime();
    const id = "conn-owner";
    const scope = { agent_id: "agent-a", conversation_id: "conv-a" };
    const neighbor = { agent_id: "agent-b", conversation_id: "conv-b" };
    const owner = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    owner.activeConnectionId = id;
    openListenerConnection({
      runtime: listener,
      connectionId: id,
      writer: control,
      streamWriter: stream,
      options: {
        connectionId: id,
        wsUrl: "ws://example.test",
        deviceId: "device",
        connectionName: "test",
        onConnected() {},
        onDisconnected() {},
        onError() {},
      },
    });
    markListenerConnectionInitialized(listener, id);
    for (const target of [scope, neighbor])
      subscribeListenerConnection(listener, id, target);
    const store = createTurnFinishedStore(directory);
    let release!: () => void;
    const ready = new Promise<void>((r) => {
      release = r;
    });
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
      expect(before?.claim).toBeUndefined();
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["stream_delta", 1],
      ]);
      release();
      expect(await head.receipts[0]?.settlement).toBe("sent");
      expect(events.map(({ type, event_seq }) => [type, event_seq])).toEqual([
        ["stream_delta", 1],
        ["stream_delta", 2],
        ["turn_finished", 3],
        ["sync_response", undefined],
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
