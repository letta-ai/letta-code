import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  getExecutionContextById,
  prepareToolExecutionContextForModel,
} from "@/tools/manager";
import type { InputCreateMessagePayload } from "@/types/input-create-message";
import { getAppServerInfoResponse } from "./commands/app-server-info";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import { resolveRuntimeToolContextOptions } from "./external-tools";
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
  trackListenerError: (
    errorType: string,
    error: unknown,
    context: string,
  ) => void;
  processIncomingMessage: (incoming: IncomingMessage) => Promise<void>;
  processQueuedTurn?: ProcessQueuedTurn;
}): (data: WebSocket.RawData) => Promise<void> {
  const options = makeOptions();
  const connection = openListenerConnection({
    runtime: params.listener,
    connectionId: options.connectionId,
    writer: socket as unknown as WebSocket,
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
    socket: socket as unknown as WebSocket,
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

test("admission installs changed tool hashes, preserves warm settings and clears an empty list", async () => {
  const scope = { agent_id: "agent-input", conversation_id: "conv-input" };
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const sent: unknown[] = [];
  const handle = setupRouter({
    listener,
    runtime,
    sent,
    tasks: [],
    trackListenerError: () => {},
    processIncomingMessage: async () => {},
  });
  const input = async (fields: Partial<InputCreateMessagePayload> = {}) => {
    const frame = JSON.parse(
      createMessageFrame("input", crypto.randomUUID()).toString(),
    );
    await handle(
      Buffer.from(
        JSON.stringify({
          ...frame,
          runtime: scope,
          payload: { ...frame.payload, ...fields },
        }),
      ),
    );
    expect(sent.at(-1)).toMatchObject({
      type: "input_accepted",
      accepted: true,
    });
    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      {
        ...resolveRuntimeToolContextOptions(listener, scope, "conn-admission"),
        runtimeContext: {
          agentId: scope.agent_id,
          conversationId: scope.conversation_id,
        },
      },
    );
    return getExecutionContextById(prepared.contextId)?.externalTools;
  };
  expect(
    getAppServerInfoResponse("info").capabilities.input_external_tools,
  ).toBe(true);
  const tool = { name: "first", description: "First", parameters: {} };
  const tools = [tool];
  const settings = { skill_sources: ["bundled"] as const };
  const first = (
    await input({
      external_tools: { hash: "1", tools },
      runtime_settings: settings,
    })
  )?.get("first");
  expect(first).toBeDefined();
  const sources = runtime.skillSources;
  expect(
    (
      await input({
        external_tools: { hash: "1", tools: [] },
        runtime_settings: settings,
      })
    )?.get("first"),
  ).toBe(first);
  expect(runtime.skillSources).toBe(sources);
  expect((await input())?.get("first")).toBe(first);
  const replaced = await input({
    external_tools: { hash: "2", tools: [{ ...tool, name: "second" }] },
  });
  expect(replaced?.has("first")).toBe(false);
  expect(replaced?.has("second")).toBe(true);
  expect(
    (await input({ external_tools: { hash: "3", tools: [] } }))?.size,
  ).toBe(0);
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
