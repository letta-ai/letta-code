import { afterEach, expect, mock, test } from "bun:test";
import WebSocket from "ws";
import { __testSetBackend, type Backend } from "@/backend";
import { HeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { queueMonitorEvent } from "@/tools/impl/monitor";
import {
  type BackgroundProcess,
  backgroundProcesses,
} from "@/tools/impl/process_manager";
import type { TeleportContinuation } from "@/types/protocol_v2";
import {
  addToMessageQueue,
  clearPendingMessages,
} from "@/utils/message-queue-bridge";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import { deleteConversationFromListener } from "./conversation-delete";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { dispatchInboundMessageWhenReady } from "./inbound-dispatch";
import {
  ordinaryInputIdentity,
  rememberInputDisposition,
} from "./input-disposition";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import {
  clearProcessServices,
  installProcessEventRouting,
} from "./process-services";
import { reserveConversationDeletion, setActiveRuntime } from "./runtime";
import {
  claimPendingTeleportAtBoundary,
  expectInboundTeleport,
  finalizeClaimedTeleport,
  finishDrainedTeleport,
  handleTeleportRequest,
  isInboundTeleportExpected,
  isRuntimeTeleportPending,
} from "./teleport";
import { admitTeleportContinueInput } from "./teleport-continue-input";
import { LocalListenerTransport } from "./transport";
import type { IncomingMessage, StartListenerOptions } from "./types";

class MockSocket {
  readonly bufferedAmount = 0;
  readyState: number = WebSocket.OPEN;
  readonly sent: unknown[] = [];

  isOpen(): boolean {
    return this.readyState === WebSocket.OPEN;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
}

function makeOptions(): StartListenerOptions {
  return {
    connectionId: "source",
    wsUrl: "ws://app-server.test",
    deviceId: "source-device",
    connectionName: "Source",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function openSource(
  listener: ReturnType<typeof createRuntime>,
  socket: MockSocket,
): void {
  const connection = openListenerConnection({
    runtime: listener,
    connectionId: "source",
    writer: socket as never,
    options: makeOptions(),
  });
  markListenerConnectionInitialized(listener, "source", connection);
}

function requestTeleport(listener: ReturnType<typeof createRuntime>): void {
  handleTeleportRequest({
    listener,
    connectionId: "source",
    command: {
      type: "teleport_request",
      request_id: "teleport-1",
      teleport_id: "teleport-1",
      runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
      target: {
        connection_id: "target",
        device_id: "target-device",
        connection_name: "Target",
      },
    },
  });
}

function inputFrame(requestId: string, clientMessageId: string): Buffer {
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

afterEach(() => {
  setActiveRuntime(null);
});

test("new production input waits outside a pending teleport", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const socket = new MockSocket();
  const sent: unknown[] = [];
  const processIncomingMessage = mock(async () => {});
  openSource(listener, socket);
  setActiveRuntime(listener);
  requestTeleport(listener);
  rememberInputDisposition(
    runtime,
    ordinaryInputIdentity("cm-known"),
    "queued",
  );
  const handleMessage = createListenerMessageHandler({
    runtime: listener,
    socket: socket as unknown as WebSocket,
    opts: makeOptions(),
    processQueuedTurn: async () => {},
    fileCommandSession: { handle: () => false },
    getParsedRuntimeScope: () => null,
    replaySyncStateForRuntime: async () => {},
    getOrCreateScopedRuntime: () => runtime,
    handleApprovalResponseInput: async () => false,
    handleChangeDeviceStateInput: async () => false,
    handleAbortMessageInput: async () => false,
    stampInboundUserMessageOtids: (incoming) => incoming,
    safeSocketSend: (_target, payload) => {
      sent.push(payload);
      return true;
    },
    runDetachedListenerTask: () => {},
    trackListenerError: () => {},
    processIncomingMessage,
  });

  await handleMessage(inputFrame("known-retry", "cm-known"));
  await handleMessage(inputFrame("new-during-switch", "cm-new"));

  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "input_accepted",
      request_id: "known-retry",
      accepted: true,
      disposition: "queued",
    }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "input_accepted",
      request_id: "new-during-switch",
      accepted: false,
    }),
  );
  expect(runtime.queueRuntime.length).toBe(0);
  expect(processIncomingMessage).not.toHaveBeenCalled();
});

test("serialized direct input cannot start after source readiness", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const socket = new MockSocket();
  openSource(listener, socket);
  setActiveRuntime(listener);
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  let releaseCurrentTurn: (() => void) | undefined;
  runtime.messageQueue = new Promise<void>((resolve) => {
    releaseCurrentTurn = resolve;
  });
  const processIncomingMessage = mock(async () => {});
  const onInputAccepted = mock(() => {});

  dispatchInboundMessageWhenReady({
    listener,
    runtime,
    incoming: {
      type: "message",
      connectionId: "source",
      agentId: "agent-1",
      conversationId: "conversation-1",
      messages: [{ role: "user", content: "follow up" }],
    },
    socket: socket as never,
    options: makeOptions(),
    processQueuedTurn: mock(async () => {}),
    processIncomingMessage,
    trackListenerError: mock(() => {}),
    onInputAccepted,
  });

  requestTeleport(listener);
  const pending = claimPendingTeleportAtBoundary({
    listener,
    agentId: "agent-1",
    conversationId: "conversation-1",
    activeTurn: true,
  });
  expect(pending).not.toBeNull();
  if (!pending) throw new Error("Teleport did not reach the source boundary");
  finalizeClaimedTeleport(listener, pending, () =>
    runtime.turnLifecycle.finish(lease, "cancelled"),
  );
  releaseCurrentTurn?.();
  await runtime.messageQueue;

  expect(onInputAccepted).toHaveBeenCalledWith({ accepted: false });
  expect(processIncomingMessage).not.toHaveBeenCalled();
});

test("accepted queue drains before teleport readiness", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const socket = new MockSocket();
  openSource(listener, socket);
  const firstLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  runtime.queueRuntime.enqueue({
    kind: "message",
    source: "user",
    content: "already accepted",
    clientMessageId: "cm-accepted",
    agentId: "agent-1",
    conversationId: "conversation-1",
  } as Parameters<typeof runtime.queueRuntime.enqueue>[0]);

  requestTeleport(listener);
  const pending = [...(listener.pendingTeleports?.values() ?? [])].find(
    (candidate) => candidate.teleportId === "teleport-1",
  );
  expect(pending?.drainAcceptedInputs).toBe(true);
  expect(
    claimPendingTeleportAtBoundary({
      listener,
      agentId: "agent-1",
      conversationId: "conversation-1",
      activeTurn: true,
    }),
  ).toBeNull();
  finishDrainedTeleport(runtime, () =>
    runtime.turnLifecycle.finish(firstLease, "end_turn"),
  );
  expect(pending?.readyAt).toBeUndefined();

  runtime.queueRuntime.consumeItems(1);
  const queuedLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  expect(
    claimPendingTeleportAtBoundary({
      listener,
      agentId: "agent-1",
      conversationId: "conversation-1",
      activeTurn: true,
    }),
  ).toBeNull();
  finishDrainedTeleport(runtime, () =>
    runtime.turnLifecycle.finish(queuedLease, "error"),
  );

  expect(pending?.readyAt).toEqual(expect.any(Number));
  expect(pending?.activeTurn).toBe(false);
  expect(socket.sent).toContainEqual(
    expect.objectContaining({
      type: "teleport_ready",
      teleport_id: "teleport-1",
      active_turn: false,
      success: true,
    }),
  );
});

test.each([
  { name: "missing continuation", continuation: undefined },
  {
    name: "transferred terminal consumers",
    continuation: {
      approvals: [],
      terminal_consumer_ids: ["slack:original", "slack:recovery"],
    },
  },
  {
    name: "completed tool result",
    continuation: {
      approvals: [
        {
          type: "tool",
          tool_call_id: "call-teleport",
          status: "success",
          tool_return: "source tool completed",
        },
      ],
    } satisfies TeleportContinuation,
  },
])("returning teleport continues once with $name", async ({ continuation }) => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const socket = new MockSocket();
  const sent: unknown[] = [];
  const tasks: Promise<void>[] = [];
  const processIncomingMessage = mock(async (_incoming: IncomingMessage) => {});
  openSource(listener, socket);
  setActiveRuntime(listener);
  expectInboundTeleport(runtime, "teleport-return");
  listener.pendingTeleports = new Map([
    [
      "teleport-outbound",
      {
        teleportId: "teleport-outbound",
        connectionId: "source",
        agentId: "agent-1",
        conversationId: "conversation-1",
        requestedAt: 1,
        drainAcceptedInputs: false,
        activeTurn: true,
        readyAt: 2,
      },
    ],
  ]);
  const handleMessage = createListenerMessageHandler({
    runtime: listener,
    socket: socket as unknown as WebSocket,
    opts: makeOptions(),
    processQueuedTurn: async () => {},
    fileCommandSession: { handle: () => false },
    getParsedRuntimeScope: () => null,
    replaySyncStateForRuntime: async () => {},
    getOrCreateScopedRuntime: () => runtime,
    handleApprovalResponseInput: async () => false,
    handleChangeDeviceStateInput: async () => false,
    handleAbortMessageInput: async () => false,
    stampInboundUserMessageOtids: (incoming) => incoming,
    safeSocketSend: (_target, payload) => {
      sent.push(payload);
      return true;
    },
    runDetachedListenerTask: (_name, task) => {
      tasks.push(task());
    },
    trackListenerError: () => {},
    processIncomingMessage,
  });

  const frame = (requestId: string, teleportId = "teleport-return") =>
    Buffer.from(
      JSON.stringify({
        type: "input",
        request_id: requestId,
        runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
        payload: {
          kind: "teleport_continue",
          teleport_id: teleportId,
          source: { device_id: "away", connection_name: "Away" },
          ...(continuation ? { continuation } : {}),
        },
      }),
    );
  await handleMessage(frame("reverse-continue"));
  await Promise.all(tasks);

  expect(isRuntimeTeleportPending(listener, "agent-1", "conversation-1")).toBe(
    false,
  );
  expect(isInboundTeleportExpected(runtime)).toBe(false);
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "input_accepted",
      request_id: "reverse-continue",
      accepted: true,
      disposition: "started",
    }),
  );
  expect(processIncomingMessage).toHaveBeenCalledTimes(1);
  expect(processIncomingMessage.mock.calls[0]?.[0].terminalConsumerIds).toEqual(
    continuation && "terminal_consumer_ids" in continuation
      ? continuation.terminal_consumer_ids
      : undefined,
  );
  expect(processIncomingMessage.mock.calls[0]?.[0].messages).toEqual([
    ...(continuation?.approvals.length
      ? [
          {
            type: "approval" as const,
            approvals: [...continuation.approvals],
            otid: "teleport-return",
          },
        ]
      : []),
    {
      role: "user",
      content:
        "<system-reminder>Teleportation to this environment is complete. Continue the existing task from this environment now.</system-reminder>",
      otid: "teleport-return:continue",
    },
  ]);

  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  await handleMessage(frame("duplicate-continue"));
  await handleMessage(frame("different-continue", "teleport-different"));
  expect(processIncomingMessage).toHaveBeenCalledTimes(1);
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "duplicate-continue",
      accepted: true,
      disposition: "started",
    }),
  );
  expect(sent).toContainEqual(
    expect.objectContaining({
      request_id: "different-continue",
      accepted: false,
      error: "Destination runtime is already processing",
    }),
  );
  runtime.turnLifecycle.finish(lease, "end_turn");
});

test("fresh teleport accept is refresh-only with no recreate hatch; duplicate carries the live-owner gate", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-refresh-only",
  );
  const acknowledgements: Array<{
    accepted: boolean;
    error?: string;
    disposition?: "started" | "queued";
    deliveryHandling?: "create" | "refresh";
    mayRecreateOwner?: () => boolean;
  }> = [];
  const base = {
    listener,
    scopedRuntime: runtime,
    connectionId: "source",
    agentId: "agent-1",
    conversationId: "conversation-refresh-only",
    onStatusChange: undefined,
    acknowledgeInput: (
      accepted: boolean,
      error?: string,
      disposition?: "started" | "queued",
      deliveryHandling?: "create" | "refresh",
      mayRecreateOwner?: () => boolean,
    ) =>
      acknowledgements.push({
        accepted,
        error,
        disposition,
        deliveryHandling,
        mayRecreateOwner,
      }),
    runDetachedListenerTask: (_name: string, _task: () => Promise<void>) => {},
    processIncomingMessage: mock(async () => {}),
  };
  const payload = {
    kind: "teleport_continue" as const,
    teleport_id: "teleport-fresh",
    source: { device_id: "source-device", connection_name: "Source" },
  };

  admitTeleportContinueInput({ ...base, payload });
  expect(acknowledgements.at(-1)).toEqual({
    accepted: true,
    error: undefined,
    disposition: "started",
    deliveryHandling: "refresh",
    mayRecreateOwner: undefined,
  });

  admitTeleportContinueInput({ ...base, payload });
  const duplicate = acknowledgements.at(-1);
  expect(duplicate?.accepted).toBe(true);
  expect(duplicate?.deliveryHandling).toBe("refresh");
  expect(duplicate?.mayRecreateOwner).toEqual(expect.any(Function));
});

test("expected teleport id survives mismatches and failed durable admission", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-expected",
  );
  expectInboundTeleport(runtime, "teleport-b");
  const acknowledgements: Array<{
    accepted: boolean;
    error?: string;
    disposition?: "started" | "queued";
  }> = [];
  const tasks: Array<() => Promise<void>> = [];
  const base = {
    listener,
    scopedRuntime: runtime,
    connectionId: "source",
    agentId: "agent-1",
    conversationId: "conversation-expected",
    onStatusChange: undefined,
    acknowledgeInput: (
      accepted: boolean,
      error?: string,
      disposition?: "started" | "queued",
    ) => acknowledgements.push({ accepted, error, disposition }),
    runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
      tasks.push(task);
    },
    processIncomingMessage: mock(async () => {}),
  };
  const payload = (teleportId: string) => ({
    kind: "teleport_continue" as const,
    teleport_id: teleportId,
    source: { device_id: "source-device", connection_name: "Source" },
  });

  admitTeleportContinueInput({ ...base, payload: payload("teleport-a") });
  expect(runtime.expectedTeleportId).toBe("teleport-b");
  expect(acknowledgements.at(-1)).toMatchObject({ accepted: false });

  admitTeleportContinueInput({
    ...base,
    payload: payload("teleport-b"),
    commitDisposition: () => false,
  });
  expect(runtime.expectedTeleportId).toBe("teleport-b");
  expect(acknowledgements.at(-1)).toMatchObject({ accepted: false });

  expect(() =>
    admitTeleportContinueInput({
      ...base,
      payload: payload("teleport-b"),
      commitDisposition: () => {
        throw new Error("injected disposition failure");
      },
    }),
  ).toThrow("injected disposition failure");
  expect(runtime.expectedTeleportId).toBe("teleport-b");

  admitTeleportContinueInput({ ...base, payload: payload("teleport-b") });
  expect(runtime.expectedTeleportId).toBeNull();
  expect(acknowledgements.at(-1)).toEqual({
    accepted: true,
    error: undefined,
    disposition: "started",
  });
  expect(tasks).toHaveLength(1);
});

test("teleport accepts re-assert but never create originator token entries (refresh-only)", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-refresh",
  );
  expectInboundTeleport(runtime, "teleport-refresh");
  const acknowledgements: Array<{
    accepted: boolean;
    error?: string;
    disposition?: "started" | "queued";
    deliveryHandling?: "create" | "refresh";
  }> = [];
  const base = {
    listener,
    scopedRuntime: runtime,
    connectionId: "source",
    agentId: "agent-1",
    conversationId: "conversation-refresh",
    onStatusChange: undefined,
    acknowledgeInput: (
      accepted: boolean,
      error?: string,
      disposition?: "started" | "queued",
      deliveryHandling?: "create" | "refresh",
    ) =>
      acknowledgements.push({ accepted, error, disposition, deliveryHandling }),
    runDetachedListenerTask: (_name: string, _task: () => Promise<void>) => {},
    processIncomingMessage: mock(async () => {}),
  };
  const payload = () => ({
    kind: "teleport_continue" as const,
    teleport_id: "teleport-refresh",
    source: { device_id: "source-device", connection_name: "Source" },
  });

  admitTeleportContinueInput({ ...base, payload: payload() });
  expect(acknowledgements.at(-1)).toMatchObject({
    accepted: true,
    deliveryHandling: "refresh",
  });

  admitTeleportContinueInput({ ...base, payload: payload() });
  expect(acknowledgements.at(-1)).toMatchObject({
    accepted: true,
    deliveryHandling: "refresh",
  });

  expect(
    acknowledgements
      .filter((ack) => ack.accepted)
      .map((ack) => ack.deliveryHandling),
  ).toEqual(["refresh", "refresh"]);
});

test("the continuation carries the frame's originator super run id so its finalizer can retire a recreated entry", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-origin-id",
  );
  const seen: Array<{ mcpOriginatorSuperRunId?: string }> = [];
  const tasks: Array<() => Promise<void>> = [];
  const base = {
    listener,
    scopedRuntime: runtime,
    connectionId: "source",
    agentId: "agent-1",
    conversationId: "conversation-origin-id",
    originatorSuperRunId: "run-teleported",
    onStatusChange: undefined,
    acknowledgeInput: () => {},
    runDetachedListenerTask: (_name: string, task: () => Promise<void>) => {
      tasks.push(task);
    },
    processIncomingMessage: mock(
      async (input: { mcpOriginatorSuperRunId?: string }) => {
        seen.push(input);
      },
    ),
  };
  admitTeleportContinueInput({
    ...base,
    payload: {
      kind: "teleport_continue" as const,
      teleport_id: "teleport-origin-id",
      source: { device_id: "source-device", connection_name: "Source" },
    },
  });
  expect(tasks).toHaveLength(1);
  return tasks[0]!().then(() => {
    expect(seen.at(-1)?.mcpOriginatorSuperRunId).toBe("run-teleported");
  });
});

test("background completions skip pending teleports but still run for other conversations", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const otherRuntime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-2",
  );
  const processQueuedTurn = mock(async (_incoming: IncomingMessage) => {});
  openSource(listener, new MockSocket());
  setActiveRuntime(listener);
  installProcessEventRouting({
    runtime: listener,
    processTransport: new LocalListenerTransport(),
    opts: makeOptions(),
    processQueuedTurn,
  });
  try {
    const release = reserveConversationDeletion(runtime.conversationId);
    try {
      addToMessageQueue({
        kind: "task_notification",
        text: "done",
        agentId: "agent-1",
        conversationId: runtime.conversationId,
      });
      expect(runtime.queueRuntime.peekReady()).toHaveLength(0);
    } finally {
      release();
    }
    requestTeleport(listener);
    expect(
      isRuntimeTeleportPending(listener, "agent-1", "conversation-1"),
    ).toBe(true);
    addToMessageQueue({
      kind: "task_notification",
      text: "Background task completed",
      agentId: "agent-1",
      conversationId: "conversation-1",
    });
    expect(runtime.queueRuntime.peekReady()).toHaveLength(0);
    expect(runtime.queuePumpScheduled).toBe(false);
    await runtime.messageQueue;
    expect(processQueuedTurn).not.toHaveBeenCalled();

    addToMessageQueue({
      kind: "task_notification",
      text: "Background task completed",
      agentId: "agent-1",
      conversationId: "conversation-2",
    });
    expect(otherRuntime.queueRuntime.peekReady()).toHaveLength(1);
    expect(otherRuntime.queuePumpScheduled).toBe(true);
    await otherRuntime.messageQueue;
    expect(processQueuedTurn).toHaveBeenCalledTimes(1);
    expect(processQueuedTurn.mock.calls[0]?.[0]).toMatchObject({
      agentId: "agent-1",
      conversationId: "conversation-2",
    });
  } finally {
    clearProcessServices(listener);
    clearPendingMessages();
  }
});

test("a late persistent monitor event cannot recreate a deleted conversation", async () => {
  const listener = createRuntime();
  const agentId = "agent-monitor";
  const backend = new HeadlessBackend(agentId);
  const { id: conversationId } = await backend.createConversation({
    agent_id: agentId,
  });
  const scope = { agentId, conversationId };
  const taskId = "late-monitor-event";
  const monitor: BackgroundProcess = {
    kind: "monitor",
    persistent: true,
    command: "watch",
    process: { kill() {} },
    status: "running",
    exitCode: null,
    runtimeScope: scope,
  };
  const processQueuedTurn = mock(async (_incoming: IncomingMessage) => {});
  setActiveRuntime(listener);
  openSource(listener, new MockSocket());
  __testSetBackend(backend);
  installProcessEventRouting({
    runtime: listener,
    processTransport: new LocalListenerTransport(),
    opts: makeOptions(),
    processQueuedTurn,
  });
  try {
    backgroundProcesses.set(taskId, monitor);
    // Persistent monitors can outlive even an ordinary idle runtime eviction.
    await expect(
      deleteConversationFromListener(backend, conversationId, listener),
    ).rejects.toThrow("pending work");
    const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
    runtime.workspaceSandbox = { root: "/workspace", isolationRoot: "/" };
    monitor.status = "completed";
    await deleteConversationFromListener(backend, conversationId, listener);
    queueMonitorEvent({ taskId, event: "buffered output", scope, secrets: {} });
    await new Promise((resolve) => setImmediate(resolve));
    expect(listener.conversationRuntimes.has(runtime.key)).toBe(false);
    expect(
      backend.listAllLocalConversations(agentId).map((c) => c.id),
    ).not.toContain(conversationId);
    expect(processQueuedTurn).not.toHaveBeenCalled();
  } finally {
    backgroundProcesses.delete(taskId);
    clearProcessServices(listener);
    __testSetBackend(null);
  }
});

test("idle conversation notifications survive backend unavailability while deletion blocks late events", async () => {
  const listener = createRuntime();
  const finish = Promise.withResolvers<void>();
  const backend = {
    retrieveConversation: mock(async () => {
      throw new Error("backend unavailable");
    }),
    deleteConversation: () => finish.promise,
  };
  const processQueuedTurn = mock(async (_incoming: IncomingMessage) => {});
  setActiveRuntime(listener);
  openSource(listener, new MockSocket());
  __testSetBackend(backend as unknown as Backend);
  installProcessEventRouting({
    runtime: listener,
    processTransport: new LocalListenerTransport(),
    opts: makeOptions(),
    processQueuedTurn,
  });
  try {
    const deleting = deleteConversationFromListener(
      backend,
      "deleted",
      listener,
    );
    for (const conversationId of ["deleted", "live"]) {
      addToMessageQueue({
        kind: "task_notification",
        text: "done",
        agentId: "agent-1",
        conversationId,
      });
    }
    finish.resolve();
    await deleting;
    addToMessageQueue({
      kind: "task_notification",
      text: "late",
      agentId: "agent-1",
      conversationId: "deleted",
    });
    expect(backend.retrieveConversation).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      [...listener.conversationRuntimes.values()].map((r) => r.conversationId),
    ).not.toContain("deleted");
    expect(
      processQueuedTurn.mock.calls.map(([msg]) => msg.conversationId),
    ).toEqual(["live"]);
  } finally {
    clearProcessServices(listener);
    __testSetBackend(null);
  }
});
