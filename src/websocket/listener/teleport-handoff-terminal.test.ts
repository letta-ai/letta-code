import { expect, mock, test } from "bun:test";
import WebSocket from "ws";
import { createBuffers } from "@/cli/helpers/accumulator";
import {
  isolateTurnFiles,
  settleTurnOutput,
} from "@/test-utils/listener-journal";
import { TestDirectory } from "@/test-utils/test-fs";
import type { TeleportContinuation } from "@/types/teleport-protocol";
import {
  requestApprovalOverWS,
  resolvePendingApprovalResolver,
} from "./approval";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import {
  getOrCreateScopedRuntime,
  promotePreparedInputTerminals,
} from "./conversation-runtime";
import {
  getInputExternalTools,
  registerRuntimeExternalTools,
  rejectPendingExternalToolCalls,
} from "./external-tools";
import {
  commitInputDisposition,
  createAcceptedInputDispositionLedger,
  ordinaryInputIdentity,
  reserveInputDisposition,
} from "./input-disposition";
import { attachTerminalConsumerToLiveAcceptedInput } from "./input-disposition-ownership";
import { routeInputFrame } from "./input-frame-router";
import {
  loadPreparedInputTerminals,
  prepareInputTerminal,
} from "./input-terminal-journal";
import {
  createInterruptedTurnStore,
  recordListenerWork,
} from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { parseServerMessage } from "./protocol-inbound";
import { setActiveRuntime } from "./runtime";
import {
  claimPendingTeleportAtBoundary,
  finalizeClaimedTeleport,
  finishClaimedTeleport,
  finishDrainedTeleport,
  handleTeleportRequest,
} from "./teleport";
import { TeleportTerminalPreparedError } from "./teleport-terminal-transfer";
import { createTurnCorrelation } from "./turn-correlation";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import { createTurnFinalizer } from "./turn-finalizer";
import {
  createTurnFinishedStore,
  replayPendingTurnFinishedToConnection,
} from "./turn-finished-replay";
import { finishListenerTurn } from "./turn-terminal";
import type { IncomingMessage, StartListenerOptions } from "./types";

const AGENT_ID = "agent-1";
const CONVERSATION_ID = "conversation-1";
const SLACK_CONSUMER = "slack:agent-1";

isolateTurnFiles();

class MockSocket {
  readonly bufferedAmount = 0;
  readonly readyState = WebSocket.OPEN;
  readonly sent: Array<{ type: string; [key: string]: unknown }> = [];

  isOpen(): boolean {
    return true;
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

function yieldSourceTurnToTeleport(
  drained: boolean,
  lateDuplicate = false,
  durableListener = true,
  forceTerminalStoreFailure = false,
  state?: Omit<TeleportContinuation, "approvals">,
) {
  const listener = createRuntime();
  if (!durableListener)
    listener.acceptedInputDispositionLedger =
      createAcceptedInputDispositionLedger({ persistentPath: null });
  const scheduleRecordedRecovery = mock(() => {});
  listener.scheduleRecordedRecovery = scheduleRecordedRecovery;
  listener.connectionId = durableListener ? "conn-source" : "source";
  const runtime = getOrCreateScopedRuntime(listener, AGENT_ID, CONVERSATION_ID);
  const socket = new MockSocket();
  openListenerConnection({
    runtime: listener,
    connectionId: "source",
    writer: socket as never,
    options: makeOptions(),
  });
  subscribeListenerConnection(listener, "source", {
    agent_id: AGENT_ID,
    conversation_id: CONVERSATION_ID,
  });
  markListenerConnectionInitialized(listener, "source");
  if (state?.external_tools)
    registerRuntimeExternalTools(
      listener,
      "source",
      { agent_id: AGENT_ID, conversation_id: CONVERSATION_ID },
      [{ tools: state.external_tools.tools }],
      undefined,
      state.external_tools.hash,
    );
  runtime.inputRuntimeSettings = state?.runtime_settings;
  const lease = runtime.turnLifecycle.begin({
    routingContexts: state?.routing_contexts,
    origin: "message",
    workingDirectory: process.cwd(),
  });
  runtime.activeConnectionId = "source";
  const revision = recordListenerWork(
    runtime,
    { runId: "run-source", terminalConsumerIds: [SLACK_CONSUMER] },
    "run_observed",
  );
  const identity = ordinaryInputIdentity("cm-source");
  const admission = reserveInputDisposition(runtime, identity);
  if (admission.kind !== "reserved") throw new Error("expected reservation");
  expect(
    commitInputDisposition(runtime, admission.reservation, "started", {
      incoming: {
        type: "message",
        agentId: AGENT_ID,
        conversationId: CONVERSATION_ID,
        messages: [],
        terminalConsumerIds: [SLACK_CONSUMER],
      },
    }),
  ).toBe(true);
  if (drained) runtime.pendingTurns = 1;
  handleTeleportRequest({
    listener,
    connectionId: "source",
    command: {
      type: "teleport_request",
      request_id: "teleport-1",
      teleport_id: "teleport-1",
      runtime: { agent_id: AGENT_ID, conversation_id: CONVERSATION_ID },
      target: {
        connection_id: "target",
        device_id: "target-device",
        connection_name: "Target",
      },
    },
  });
  if (lateDuplicate) {
    expect(
      attachTerminalConsumerToLiveAcceptedInput(
        runtime,
        identity,
        "slack:recovery",
      ),
    ).toBe(true);
  }
  if (drained) runtime.pendingTurns = 0;
  const incoming: IncomingMessage = {
    type: "message",
    agentId: AGENT_ID,
    conversationId: CONVERSATION_ID,
    terminalConsumerIds: [SLACK_CONSUMER],
    durableInputIdentities: identity ? [identity] : [],
    messages: [{ role: "user", content: "reply in the Slack thread" }],
  };
  const ownership = createTurnDurabilityOwnership();
  ownership.recordInput(incoming);
  const finalizer = createTurnFinalizer({
    runtime,
    turnLease: lease,
    socket: socket as never,
    ownership,
    turnCorrelation: createTurnCorrelation(runtime, incoming, "batch-1"),
    buffers: createBuffers(AGENT_ID),
    agentId: AGENT_ID,
    conversationId: CONVERSATION_ID,
    interruptedRevisionRef: { current: revision },
  });
  if (forceTerminalStoreFailure) {
    const store = createTurnFinishedStore();
    for (let index = 0; index < 64; index += 1) {
      store.put(
        AGENT_ID,
        CONVERSATION_ID,
        {
          type: "turn_finished",
          turn_id: `capacity-${index}`,
          stop_reason: "end_turn",
          terminal_consumer_ids: [`capacity:${index}`],
        },
        {
          connectionId: `capacity-${index}`,
          canRotate: false,
          lineageId: `capacity-${index}`,
        },
      );
    }
    expect(() =>
      finalizer.finishTurn({
        stopReason: "cancelled",
        agentId: AGENT_ID,
        conversationId: CONVERSATION_ID,
      }),
    ).toThrow(TeleportTerminalPreparedError);
    return { listener, runtime, socket, scheduleRecordedRecovery };
  }
  const transition = finalizer.finishTurn({
    stopReason: drained ? "end_turn" : "cancelled",
    agentId: AGENT_ID,
    conversationId: CONVERSATION_ID,
  });
  expect(transition.finished).toBe(true);
  expect(runtime.turnLifecycle.kind).toBe("idle");
  return { listener, runtime, socket, scheduleRecordedRecovery };
}

test("a post-prepare terminal-store failure preserves transferred ownership", async () => {
  await withTemporaryHome(async () => {
    const { listener, scheduleRecordedRecovery } = yieldSourceTurnToTeleport(
      false,
      true,
      true,
      true,
    );
    const interrupted = createInterruptedTurnStore().read(
      AGENT_ID,
      CONVERSATION_ID,
    );
    expect(interrupted?.teleport?.teleportId).toBe("teleport-1");
    expect(interrupted?.teleport?.continuation?.terminal_consumer_ids).toEqual([
      SLACK_CONSUMER,
      "slack:recovery",
    ]);
    expect(
      loadPreparedInputTerminals(listener)[0]?.message.terminal_consumer_ids,
    ).toBeUndefined();
    expect(scheduleRecordedRecovery).toHaveBeenCalledTimes(1);
  });
});

async function withTemporaryHome(run: () => Promise<void>): Promise<void> {
  const oldHome = process.env.HOME;
  const directory = new TestDirectory();
  process.env.HOME = directory.path;
  try {
    await run();
  } finally {
    createInterruptedTurnStore().remove(AGENT_ID, CONVERSATION_ID);
    directory.cleanup();
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }
}

test("an active-turn teleport handoff publishes readiness without a source turn_finished", async () => {
  await withTemporaryHome(async () => {
    const { runtime, socket } = yieldSourceTurnToTeleport(false, true);
    await settleTurnOutput(runtime);
    const types = socket.sent.map((message) => message.type);

    expect(types).toContain("teleport_ready");
    expect(types).not.toContain("turn_finished");
    expect(socket.sent).toContainEqual(
      expect.objectContaining({
        type: "teleport_ready",
        teleport_id: "teleport-1",
        success: true,
        active_turn: true,
        continuation: {
          approvals: [],
          terminal_consumer_ids: [SLACK_CONSUMER, "slack:recovery"],
        },
      }),
    );

    expect(
      createTurnFinishedStore().read(AGENT_ID, CONVERSATION_ID)?.terminals ??
        [],
    ).toEqual([]);
    socket.sent.length = 0;
    replayPendingTurnFinishedToConnection(socket as never, runtime, "source");
    expect(socket.sent).toEqual([]);

    const unavailable = yieldSourceTurnToTeleport(false, false, false).socket;
    expect(unavailable.sent).toContainEqual(
      expect.objectContaining({
        type: "turn_finished",
        terminal_consumer_ids: [SLACK_CONSUMER],
      }),
    );
    expect(unavailable.sent).not.toContainEqual(
      expect.objectContaining({ type: "teleport_ready" }),
    );
  });
});

test("a drained teleport still reports the finished turn before readiness", async () => {
  await withTemporaryHome(async () => {
    const { runtime, socket } = yieldSourceTurnToTeleport(true);
    await settleTurnOutput(runtime);
    const types = socket.sent.map((message) => message.type);
    const finishedIndex = types.indexOf("turn_finished");
    const readyIndex = types.indexOf("teleport_ready");

    expect(finishedIndex).toBeGreaterThanOrEqual(0);
    expect(readyIndex).toBeGreaterThan(finishedIndex);
    expect(socket.sent[finishedIndex]).toMatchObject({
      stop_reason: "end_turn",
      terminal_consumer_ids: [SLACK_CONSUMER],
    });
    expect(socket.sent[readyIndex]).toMatchObject({ active_turn: false });
  });
});

test("restart promotion keeps transferred consumers off the source terminal", async () => {
  await withTemporaryHome(async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(
      listener,
      AGENT_ID,
      CONVERSATION_ID,
    );
    const identity = ordinaryInputIdentity("cm-crash-handoff");
    const admission = reserveInputDisposition(runtime, identity);
    if (admission.kind !== "reserved") throw new Error("expected reservation");
    expect(
      commitInputDisposition(runtime, admission.reservation, "started", {
        incoming: {
          type: "message",
          agentId: AGENT_ID,
          conversationId: CONVERSATION_ID,
          messages: [],
          terminalConsumerIds: [SLACK_CONSUMER, "slack:recovery"],
        },
      }),
    ).toBe(true);
    expect(
      prepareInputTerminal(runtime, identity ? [identity] : [], {
        scope: { agentId: AGENT_ID, conversationId: CONVERSATION_ID },
        message: {
          type: "turn_finished",
          turn_id: "turn-crash-handoff",
          stop_reason: "cancelled",
          terminal_consumer_ids: [SLACK_CONSUMER, "slack:recovery"],
        },
        owner: {
          connectionId: "source",
          canRotate: false,
          lineageId: "source",
        },
        persistWithoutConsumers: true,
        suppressConsumerPublication: true,
      }),
    ).toBe(true);
    const terminalStore = createTurnFinishedStore();
    promotePreparedInputTerminals(listener, terminalStore, {
      agentId: AGENT_ID,
      conversationId: CONVERSATION_ID,
    });

    expect(
      terminalStore.read(AGENT_ID, CONVERSATION_ID)?.terminals[0]?.message,
    ).toEqual({
      type: "turn_finished",
      turn_id: "turn-crash-handoff",
      stop_reason: "cancelled",
    });
  });
});

test("a teleported batch restores its tools and settings and routes approvals and terminal on the destination", async () => {
  const routing = ["first", "second"].map((id) => ({
    client_message_id: id,
    routing_context: { sender: id },
  }));
  const tools = {
    hash: "v1",
    tools: [{ name: "reply", description: "Reply", parameters: {} }],
  };
  const settings = { skill_sources: ["bundled"] as const };
  let continuation: unknown;
  await withTemporaryHome(async () => {
    const { socket, listener } = yieldSourceTurnToTeleport(
      false,
      false,
      true,
      false,
      {
        routing_contexts: routing,
        external_tools: tools,
        runtime_settings: settings,
      },
    );
    continuation = socket.sent.find(
      (frame) => frame.type === "teleport_ready",
    )?.continuation;
    rejectPendingExternalToolCalls(listener, "source shut down");
  });
  const scope = { agent_id: AGENT_ID, conversation_id: CONVERSATION_ID };
  const parsed = parseServerMessage(
    Buffer.from(
      JSON.stringify({
        type: "input",
        request_id: "resume",
        runtime: scope,
        payload: {
          kind: "teleport_continue",
          teleport_id: "teleport-1",
          source: { device_id: "source", connection_name: "source" },
          continuation,
        },
      }),
    ),
  );
  if (parsed?.type !== "input") throw new Error("Invalid continuation");
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, AGENT_ID, CONVERSATION_ID);
  const socket = new MockSocket();
  const transport = socket as unknown as WebSocket;
  const tasks: Promise<void>[] = [];
  setActiveRuntime(listener);
  try {
    openListenerConnection({
      runtime: listener,
      connectionId: "target",
      writer: transport,
      options: { ...makeOptions(), connectionId: "target" },
    });
    markListenerConnectionInitialized(listener, "target");
    await routeInputFrame({
      runtime: listener,
      socket: transport,
      opts: makeOptions(),
      connectionId: "target",
      parsed,
      frameBytes: 0,
      subscribeToScope: () =>
        subscribeListenerConnection(listener, "target", scope),
      getOrCreateScopedRuntime,
      handleApprovalResponseInput: async () => false,
      stampInboundUserMessageOtids: (input) => input,
      processQueuedTurn: async () => {},
      trackListenerError: () => {},
      safeSocketSend: (_socket, frame) => {
        expect(frame).toMatchObject({ type: "input_accepted", accepted: true });
        expect(getInputExternalTools(listener, scope)).toEqual(tools);
        expect(runtime.skillSources).toEqual(["bundled"]);
        return true;
      },
      runDetachedListenerTask: (_name, task) => {
        tasks.push(task());
      },
      processIncomingMessage: async (
        _input,
        _socket,
        _runtime,
        _status,
        _connection,
        _batch,
        lease,
      ) => {
        if (!lease) throw new Error("Missing admitted teleport lease");
        const approval = requestApprovalOverWS(
          runtime,
          transport,
          lease,
          "approve",
          {
            type: "control_request",
            request_id: "approve",
            request: {
              subtype: "can_use_tool",
              tool_name: "reply",
              input: {},
              tool_call_id: "call",
              permission_suggestions: [],
              blocked_path: null,
            },
          },
        );
        resolvePendingApprovalResolver(
          runtime,
          { request_id: "approve", decision: { behavior: "allow" } },
          "target",
        );
        await approval;
        finishListenerTurn(runtime, lease, {
          socket: transport,
          conversationId: CONVERSATION_ID,
          turnId: "resumed",
          stopReason: "end_turn",
          forgetWork: () => {},
        });
      },
    });
    await Promise.all(tasks);
    for (const type of ["control_request", "turn_finished"])
      expect(socket.sent).toContainEqual(
        expect.objectContaining({ type, routing_contexts: routing }),
      );
  } finally {
    rejectPendingExternalToolCalls(listener, "test cleanup");
    setActiveRuntime(null);
  }
});

test("teleport readiness is fenced by durable source terminal commit", async () => {
  const listener = createRuntime();
  listener.connectionId = "conn-source";
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const socket = new MockSocket();
  openListenerConnection({
    runtime: listener,
    connectionId: "source",
    writer: socket as never,
    options: makeOptions(),
  });
  subscribeListenerConnection(listener, "source", {
    agent_id: "agent-1",
    conversation_id: "conversation-1",
  });
  markListenerConnectionInitialized(listener, "source");
  handleTeleportRequest({
    listener,
    connectionId: "source",
    command: {
      type: "teleport_request",
      request_id: "teleport-gated",
      teleport_id: "teleport-gated",
      runtime: { agent_id: "agent-1", conversation_id: "conversation-1" },
      target: {
        connection_id: "target",
        device_id: "target-device",
        connection_name: "Target",
      },
    },
  });
  const pending = claimPendingTeleportAtBoundary({
    listener,
    agentId: "agent-1",
    conversationId: runtime.conversationId,
    activeTurn: true,
  });
  if (!pending) throw new Error("expected claimed teleport");
  socket.sent.length = 0;

  expect(
    finalizeClaimedTeleport(listener, pending, () => ({ finished: false })),
  ).toEqual({ finished: false });
  expect(socket.sent).toEqual([]);
  expect(pending.readyAt).toBeUndefined();
  expect(
    finalizeClaimedTeleport(
      listener,
      pending,
      () => ({ finished: true }),
      () => false,
    ),
  ).toEqual({ finished: true });
  expect(socket.sent).toEqual([]);
  expect(pending.readyAt).toBeUndefined();
  expect(
    finishClaimedTeleport(runtime, pending, (options) =>
      finishListenerTurn(runtime, lease, {
        ...options,
        socket: socket as never,
        turnId: "turn-gated",
      }),
    ).finished,
  ).toBe(true);
  await settleTurnOutput(runtime);
  expect(socket.sent).toContainEqual(
    expect.objectContaining({
      type: "teleport_ready",
      teleport_id: "teleport-gated",
    }),
  );
});

test("a text-only turn becomes ready at its end-turn boundary", () => {
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const socket = new MockSocket();
  openListenerConnection({
    runtime: listener,
    connectionId: "cloud-relay",
    writer: socket as never,
    options: makeOptions(),
  });
  handleTeleportRequest({
    listener,
    connectionId: "cloud-relay",
    command: {
      type: "teleport_request",
      request_id: "teleport-text",
      teleport_id: "teleport-text",
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      target: {
        connection_id: "target-connection",
        device_id: "target-device",
        connection_name: "Cloud",
      },
    },
  });

  finishDrainedTeleport(runtime, (options) =>
    finishListenerTurn(runtime, lease, {
      ...options,
      socket: socket as never,
      turnId: "turn-text",
    }),
  );

  const pending = [...(listener.pendingTeleports?.values() ?? [])].find(
    (teleport) => teleport.teleportId === "teleport-text",
  );
  expect(pending?.readyAt).toEqual(expect.any(Number));
});
