import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import type { InputCommand } from "@/types/protocol_v2";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import {
  createIncomingMessage,
  dispatchInboundMessageWhenReady,
} from "./inbound-dispatch";
import { createAcceptedInputDispositionLedger } from "./input-disposition";
import { routeInputFrame } from "./input-frame-router";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import type { StartListenerOptions } from "./types";

const socket = {
  readyState: 1,
  bufferedAmount: 0,
  isOpen: () => true,
  send: () => {},
} as unknown as WebSocket;
const options: StartListenerOptions = {
  connectionId: "conn-handoff",
  wsUrl: "local://test",
  deviceId: "device",
  connectionName: "test",
  onConnected: () => {},
  onDisconnected: () => {},
  onError: () => {},
};
const scope = { agent_id: "agent-1", conversation_id: "conversation-1" };
const frame: InputCommand = {
  type: "input",
  request_id: "admit",
  runtime: scope,
  payload: {
    kind: "create_message",
    messages: [{ role: "user", content: "once", client_message_id: "cm-one" }],
  },
};

afterEach(() => {
  setActiveRuntime(null);
});

async function admitDuringHeldSync() {
  const root = await mkdtemp(join(tmpdir(), "queued-handoff-"));
  const syncing = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let hold = false;
  const store = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "fixture",
    io: {
      sync: async (file) => {
        if (hold) {
          syncing.resolve();
          await resume.promise;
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
    scope.agent_id,
    scope.conversation_id,
  );
  runtime.queuePumpScheduled = true;
  setActiveRuntime(listener);
  const receipts: unknown[] = [];
  return {
    listener,
    runtime,
    receipts,
    syncing: syncing.promise,
    resume: resume.resolve,
    restore: () => restoreDurableQueuedInputs(listener, undefined, []),
    queued: () =>
      runtime.queueRuntime.peek().map((item) => item.clientMessageId),
    route() {
      hold = true;
      return routeInputFrame({
        runtime: listener,
        socket,
        connectionId: options.connectionId,
        opts: options,
        parsed: frame,
        frameBytes: Buffer.byteLength(JSON.stringify(frame)),
        processQueuedTurn: async () => {},
        getOrCreateScopedRuntime,
        handleApprovalResponseInput: async () => false,
        stampInboundUserMessageOtids: (incoming) => incoming,
        safeSocketSend: (_socket, payload) => {
          receipts.push(payload);
          return true;
        },
        runDetachedListenerTask: (_name, task) => {
          void task();
        },
        trackListenerError: (_type, error) => {
          throw error;
        },
        processIncomingMessage: async () => {},
      });
    },
    dispatch() {
      hold = true;
      const accepted = Promise.withResolvers<void>();
      dispatchInboundMessageWhenReady({
        listener,
        runtime,
        incoming: createIncomingMessage(scope, frame.payload as never),
        socket,
        options,
        processQueuedTurn: async () => {},
        processIncomingMessage: async () => {},
        trackListenerError: (_type, error) => accepted.reject(error),
        onInputAccepted: (result) => {
          receipts.push(result);
          accepted.resolve();
        },
      });
      return accepted.promise;
    },
    async close() {
      resume.resolve();
      listener.intentionallyClosed = true;
      await store.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

test.each(["route", "dispatch"] as const)(
  "a restore during the %s admission's durability wait leaves the ingress as the input's only queue producer",
  async (ingress) => {
    const fixture = await admitDuringHeldSync();
    try {
      const admitted = fixture[ingress]();
      await fixture.syncing;
      expect(fixture.restore()).toBe(0);
      expect(fixture.queued()).toEqual([]);
      fixture.resume();
      await admitted;
      expect(fixture.queued()).toEqual(["cm-one"]);
      expect(fixture.receipts).toEqual([
        expect.objectContaining({ accepted: true, disposition: "queued" }),
      ]);
      expect(fixture.restore()).toBe(0);
      expect(fixture.queued()).toEqual(["cm-one"]);
    } finally {
      await fixture.close();
    }
  },
  30_000,
);

test("an admission that loses its connection during the durability wait hands the input to exactly one restore", async () => {
  const fixture = await admitDuringHeldSync();
  try {
    const { listener } = fixture;
    openListenerConnection({
      runtime: listener,
      connectionId: options.connectionId,
      writer: socket,
      options,
    });
    markListenerConnectionInitialized(listener, options.connectionId);
    const refilled = Promise.withResolvers<number>();
    listener.restoreDurableQueuedInputs = () => {
      const restored = fixture.restore();
      refilled.resolve(restored);
      return restored;
    };
    const admitted = fixture.route();
    await fixture.syncing;
    closeListenerConnection(listener, options.connectionId);
    expect(fixture.restore()).toBe(0);
    fixture.resume();
    await admitted;
    expect(await refilled.promise).toBe(1);
    expect(fixture.queued()).toEqual(["cm-one"]);
    expect(fixture.receipts).toEqual([]);
    expect(fixture.restore()).toBe(0);
    expect(fixture.queued()).toEqual(["cm-one"]);
  } finally {
    await fixture.close();
  }
}, 30_000);
