import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  getExecutionContextById,
  prepareToolExecutionContextForModel,
} from "@/tools/manager";
import { releaseToolExecutionContext } from "@/tools/tool-context-retention";
import type { InputCommand } from "@/types/protocol_v2";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import {
  bindInlineExternalTools,
  registerRuntimeExternalTools,
  resolveRuntimeToolContextOptions,
} from "./external-tools";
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
    route(parsed: InputCommand = frame) {
      hold = true;
      return routeInputFrame({
        runtime: listener,
        socket,
        connectionId: options.connectionId,
        opts: options,
        parsed,
        frameBytes: Buffer.byteLength(JSON.stringify(parsed)),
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

test.each([
  { subscriber: "original" },
  { subscriber: "other" },
  { subscriber: "replacement" },
  { subscriber: "none" },
  { subscriber: "none", clear: true },
])(
  "durable inline replay respects the admitting connection with %j",
  async ({ subscriber, clear }) => {
    const fixture = await admitDuringHeldSync();
    const { listener, runtime } = fixture;
    const connect = (connectionId: string) => {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer:
          connectionId === options.connectionId
            ? socket
            : ({ ...socket } as WebSocket),
        options: { ...options, connectionId },
      });
      markListenerConnectionInitialized(listener, connectionId);
      subscribeListenerConnection(listener, connectionId, scope);
    };
    const definition = {
      name: "lookup_inline",
      description: "Lookup",
      parameters: { type: "object" },
    };
    try {
      if (subscriber === "original" || subscriber === "other")
        connect("observer");
      connect(options.connectionId);
      if (frame.payload.kind !== "create_message")
        throw new Error("Missing input");
      const admitted = fixture.route({
        ...frame,
        payload: {
          ...frame.payload,
          external_tools: { hash: "v1", tools: clear ? [] : [definition] },
        },
      });
      await fixture.syncing;
      fixture.resume();
      await admitted;
      expect(fixture.queued()).toEqual(["cm-one"]);
      listener.conversationRuntimes.delete(runtime.key);
      if (subscriber !== "original")
        closeListenerConnection(listener, options.connectionId);
      if (subscriber === "replacement") connect(options.connectionId);
      expect(fixture.restore()).toBe(1);
      const restored = getOrCreateScopedRuntime(
        listener,
        scope.agent_id,
        scope.conversation_id,
      );
      const [replay] = restored.queuedMessagesByItemId.values();
      expect(replay?.messages).toHaveLength(1);
      const binding = bindInlineExternalTools(restored, replay);
      if (subscriber === "original") {
        expect(binding?.tools.get(definition.name)?.connectionId).toBe(
          options.connectionId,
        );
        return;
      }
      expect(replay?.connectionId).toBeUndefined();
      if (!clear) expect(binding).toBeUndefined();
      if (subscriber !== "none") return;
      registerRuntimeExternalTools(listener, "recovery", scope, [
        { tools: [{ ...definition, name: "lookup_recovery" }] },
      ]);
      const lease = restored.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
        inlineExternalTools: binding,
      });
      const { contextId } = await prepareToolExecutionContextForModel(
        undefined,
        {
          ...resolveRuntimeToolContextOptions(listener, scope, lease),
          runtimeContext: {
            agentId: scope.agent_id,
            conversationId: scope.conversation_id,
          },
        },
      );
      try {
        const tools = getExecutionContextById(contextId)?.externalTools;
        if (clear) expect(tools?.size).toBe(0);
        else
          expect(tools?.get("lookup_recovery")?.connectionId).toBe("recovery");
        expect(tools?.has(definition.name)).toBe(false);
      } finally {
        releaseToolExecutionContext(contextId);
        restored.turnLifecycle.finish(lease, "end_turn");
      }
    } finally {
      registerRuntimeExternalTools(listener, "recovery", scope, []);
      await fixture.close();
    }
  },
);
