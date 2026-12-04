import { afterEach, expect, mock, test } from "bun:test";
import WebSocket from "ws";
import {
  isolateTurnFiles,
  settleTurnOutput,
} from "@/test-utils/listener-journal";
import type { TeleportContinuation } from "@/types/protocol_v2";
import {
  addToMessageQueue,
  clearPendingMessages,
} from "@/utils/message-queue-bridge";
import { finishListenerTurn } from "@/websocket/listener/turn-terminal";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  suspendListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  getInputExternalTools,
  registerRuntimeExternalTools,
  rejectPendingExternalToolCalls,
} from "./external-tools";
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
import { setActiveRuntime } from "./runtime";
import {
  claimPendingTeleportAtBoundary,
  expectInboundTeleport,
  finishClaimedTeleport,
  finishDrainedTeleport,
  handleTeleportRequest,
  isInboundTeleportExpected,
  isRuntimeTeleportPending,
} from "./teleport";
import { admitTeleportContinueInput } from "./teleport-continue-input";
import { LocalListenerTransport } from "./transport";
import type { IncomingMessage, StartListenerOptions } from "./types";

isolateTurnFiles();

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
    {
      incoming: {
        type: "message",
        messages: [{ role: "user", content: "known", otid: "cm-known" }],
      },
    },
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
  listener.connectionId = "conn-source";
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
  finishClaimedTeleport(runtime, pending, (options) =>
    finishListenerTurn(runtime, lease, {
      ...options,
      socket: socket as never,
      turnId: "turn-original",
    }),
  );
  releaseCurrentTurn?.();
  await runtime.messageQueue;

  expect(onInputAccepted).toHaveBeenCalledWith({ accepted: false });
  expect(processIncomingMessage).not.toHaveBeenCalled();
});

test("accepted queue drains before teleport readiness", async () => {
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
  finishDrainedTeleport(runtime, (options) =>
    finishListenerTurn(runtime, queuedLease, {
      ...options,
      stopReason: "error",
      socket: socket as never,
      turnId: "turn-queued",
    }),
  );
  await settleTurnOutput(runtime);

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

test("fresh teleport accept is refresh-only with no recreate hatch; duplicate carries the live-owner gate", async () => {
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

  await admitTeleportContinueInput({ ...base, payload });
  expect(acknowledgements.at(-1)).toEqual({
    accepted: true,
    error: undefined,
    disposition: "started",
    deliveryHandling: "refresh",
    mayRecreateOwner: undefined,
  });

  await admitTeleportContinueInput({ ...base, payload });
  const duplicate = acknowledgements.at(-1);
  expect(duplicate?.accepted).toBe(true);
  expect(duplicate?.deliveryHandling).toBe("refresh");
  expect(duplicate?.mayRecreateOwner).toEqual(expect.any(Function));
});

test("expected teleport id survives mismatches and failed durable admission", async () => {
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

  await admitTeleportContinueInput({ ...base, payload: payload("teleport-a") });
  expect(runtime.expectedTeleportId).toBe("teleport-b");
  expect(acknowledgements.at(-1)).toMatchObject({ accepted: false });

  await admitTeleportContinueInput({
    ...base,
    payload: payload("teleport-b"),
    commitDisposition: () => false,
  });
  expect(runtime.expectedTeleportId).toBe("teleport-b");
  expect(acknowledgements.at(-1)).toMatchObject({ accepted: false });

  await expect(
    Promise.resolve().then(() =>
      admitTeleportContinueInput({
        ...base,
        payload: payload("teleport-b"),
        commitDisposition: () => {
          throw new Error("injected disposition failure");
        },
      }),
    ),
  ).rejects.toThrow("injected disposition failure");
  expect(runtime.expectedTeleportId).toBe("teleport-b");

  await admitTeleportContinueInput({ ...base, payload: payload("teleport-b") });
  expect(runtime.expectedTeleportId).toBeNull();
  expect(acknowledgements.at(-1)).toEqual({
    accepted: true,
    error: undefined,
    disposition: "started",
  });
  expect(tasks).toHaveLength(1);
});

test("only the durably admitted teleport can install state before its turn is dispatched", async () => {
  const listener = createRuntime();
  const scope = { agent_id: "agent-1", conversation_id: "handoff-owner" };
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const tools = (name: string) => ({
    hash: name,
    tools: [{ name, description: name, parameters: {} }],
  });
  registerRuntimeExternalTools(
    listener,
    "previous",
    scope,
    [{ tools: tools("previous").tools }],
    undefined,
    "previous",
  );
  const previous = { skill_sources: ["global"] as const };
  runtime.inputRuntimeSettings = previous;
  const submit = (
    id: string,
    connectionId: string,
    commitDisposition?: Parameters<
      typeof admitTeleportContinueInput
    >[0]["commitDisposition"],
  ) => {
    const ack = mock((_accepted: boolean) => {});
    const dispatch = mock((_name: string, _task: () => Promise<void>) => {});
    const completed = admitTeleportContinueInput({
      listener,
      scopedRuntime: runtime,
      connectionId,
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      payload: {
        kind: "teleport_continue",
        teleport_id: id,
        source: { device_id: "source", connection_name: "source" },
        continuation: {
          approvals: [],
          external_tools: tools(connectionId),
          runtime_settings: {
            skill_sources: ["bundled"],
            bundled_skills: [connectionId],
          },
        },
      },
      onStatusChange: undefined,
      acknowledgeInput: ack,
      runDetachedListenerTask: dispatch,
      processIncomingMessage: async () => {},
      commitDisposition,
    });
    return { ack, dispatch, completed };
  };
  try {
    const failed = submit("first", "rejected", () => false);
    await failed.completed;
    expect(failed.ack.mock.calls[0]?.[0]).toBe(false);
    expect(getInputExternalTools(listener, scope)).toEqual(tools("previous"));
    expect(runtime.inputRuntimeSettings).toBe(previous);
    expect(runtime.bundledSkills).toBeUndefined();
    expect(runtime.turnLifecycle.kind).toBe("idle");
    const winner = submit("first", "winner");
    const competitor = submit("second", "competitor");
    const redelivery = submit("first", "redelivery");
    await Promise.all([
      winner.completed,
      competitor.completed,
      redelivery.completed,
    ]);
    expect(winner.ack.mock.calls[0]?.[0]).toBe(true);
    expect(winner.dispatch).toHaveBeenCalledTimes(1);
    expect(competitor.ack.mock.calls[0]?.[0]).toBe(false);
    expect(competitor.dispatch).not.toHaveBeenCalled();
    expect(redelivery.ack.mock.calls[0]?.[0]).toBe(true);
    expect(redelivery.dispatch).not.toHaveBeenCalled();
    expect(getInputExternalTools(listener, scope)).toEqual(tools("winner"));
    expect(runtime.bundledSkills).toEqual(["winner"]);
    expect(runtime.activeConnectionId).toBe("winner");
    const lease = runtime.turnLifecycle.currentLease;
    if (!lease) throw new Error("Missing winning handoff lease");
    runtime.turnLifecycle.finish(lease, "end_turn");

    const cancelled = submit("third", "cancelled");
    runtime.turnLifecycle.requestCancellation({ cause: "explicit_user" });
    await cancelled.completed;
    expect(cancelled.ack.mock.calls[0]?.[0]).toBe(true);
    expect(cancelled.dispatch).not.toHaveBeenCalled();
    expect(getInputExternalTools(listener, scope)).toEqual(tools("winner"));
    expect(runtime.turnLifecycle.kind).toBe("idle");
  } finally {
    rejectPendingExternalToolCalls(listener, "test cleanup");
  }
});

test("a replaced connection cannot install a teleport after waiting for input settings", async () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conv-replaced",
  );
  const oldSocket = new MockSocket();
  openSource(listener, oldSocket);
  let release!: () => void;
  runtime.applyingInputSettings = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ack = mock((_accepted: boolean) => {});
  const dispatch = mock(() => {});
  const pending = admitTeleportContinueInput({
    listener,
    scopedRuntime: runtime,
    socket: oldSocket as unknown as WebSocket,
    connectionId: "source",
    agentId: "agent-1",
    conversationId: "conv-replaced",
    payload: {
      kind: "teleport_continue",
      teleport_id: "stale",
      source: { device_id: "remote", connection_name: "remote" },
      continuation: {
        approvals: [],
        external_tools: { hash: "stale", tools: [] },
        runtime_settings: { skill_sources: ["bundled"] },
      },
    },
    acknowledgeInput: ack,
    onStatusChange: undefined,
    runDetachedListenerTask: dispatch,
    processIncomingMessage: async () => {},
  });
  suspendListenerConnection(listener, "source");
  openSource(listener, new MockSocket());
  runtime.applyingInputSettings = undefined;
  release();
  await pending;
  expect(ack.mock.calls[0]?.[0]).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  expect(runtime.inputRuntimeSettings).toBeUndefined();
  expect(
    getInputExternalTools(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-replaced",
    }),
  ).toBeUndefined();
});

test("teleport accepts re-assert but never create originator token entries (refresh-only)", async () => {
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

  await admitTeleportContinueInput({ ...base, payload: payload() });
  expect(acknowledgements.at(-1)).toMatchObject({
    accepted: true,
    deliveryHandling: "refresh",
  });

  await admitTeleportContinueInput({ ...base, payload: payload() });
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

test("the continuation carries the frame's originator super run id so its finalizer can retire a recreated entry", async () => {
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
  await admitTeleportContinueInput({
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
