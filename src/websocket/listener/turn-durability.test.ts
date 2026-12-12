import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  settleTurnOutput,
  turnRuleDirectory,
} from "@/test-utils/listener-journal";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  suspendListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import type { ListenerTransport } from "./transport";
import {
  acknowledgeTurnFinished,
  createTurnFinishedStore,
  encodeTurnFinishedScope,
  replayPendingTurnFinishedToConnection,
  TURN_FINISHED_REPLAY_TTL_MS,
} from "./turn-finished-replay";
import { finishListenerTurn } from "./turn-terminal";

const directories: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "listener-durability-"));
  directories.push(directory);
  return directory;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for durability state");
}

function recordedWork() {
  return {
    agentId: "agent-1",
    conversationId: "conversation-1",
    runId: "run-1",
    toolCallIds: ["tool-1"],
    results: [
      {
        type: "tool" as const,
        tool_call_id: "tool-1",
        tool_return: "exact-result",
        status: "success" as const,
      },
    ],
    requestOtid: "otid-1",
    workingDirectory: process.cwd(),
  };
}

test("transport interruption retains executed work while explicit abort removes it", () => {
  const store = createInterruptedTurnStore(
    turnRuleDirectory(temporaryDirectory()),
  );
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );

  store.write(recordedWork());
  const transportLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  runtime.turnLifecycle.markTransportInterruption(transportLease);
  finishListenerTurn(runtime, transportLease, {
    stopReason: "cancelled",
    conversationId: "conversation-1",
    forgetWork: () => store.remove("agent-1", "conversation-1"),
  });
  expect(store.read("agent-1", "conversation-1")?.results).toEqual(
    recordedWork().results,
  );

  const abortLease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  runtime.turnLifecycle.requestCancellation({ cause: "explicit_user" });
  finishListenerTurn(runtime, abortLease, {
    stopReason: "cancelled",
    conversationId: "conversation-1",
    forgetWork: () => store.remove("agent-1", "conversation-1"),
  });
  expect(store.read("agent-1", "conversation-1")).toBeNull();
});

test("a backpressure drop replays turn_finished once to its replacement", async () => {
  const store = createTurnFinishedStore(
    turnRuleDirectory(temporaryDirectory()),
  );
  const predecessor = createRuntime();
  predecessor.connectionId = "conn-predecessor";
  const predecessorRuntime = getOrCreateScopedRuntime(
    predecessor,
    "agent-1",
    "conversation-1",
  );
  const blockedTransport: ListenerTransport = {
    kind: "local",
    bufferedAmount: 17 * 1024 * 1024,
    isOpen: () => true,
    send: () => {
      throw new Error("backpressured terminal must not be sent");
    },
  };
  const blockedConnection = openListenerConnection({
    runtime: predecessor,
    connectionId: "conn-predecessor",
    writer: blockedTransport,
    options: {
      connectionId: "conn-predecessor",
      wsUrl: "local://test",
      deviceId: "device",
      connectionName: "test",
      connectionIdCanResume: false,
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    },
  });
  subscribeListenerConnection(predecessor, blockedConnection.id, {
    agent_id: "agent-1",
    conversation_id: "conversation-1",
  });
  markListenerConnectionInitialized(
    predecessor,
    blockedConnection.id,
    blockedConnection,
  );
  predecessorRuntime.activeConnectionId = blockedConnection.id;
  const lease = predecessorRuntime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  predecessorRuntime.turnLifecycle.markTransportInterruption(lease);
  finishListenerTurn(predecessorRuntime, lease, {
    socket: blockedTransport,
    turnId: "turn-1",
    runId: "run-1",
    stopReason: "cancelled",
    agentId: "agent-1",
    conversationId: "conversation-1",
    terminalConsumerIds: ["slack:agent-1"],
    turnFinishedStore: store,
    forgetWork: () => {},
  });
  suspendListenerConnection(predecessor, blockedConnection.id);
  await waitFor(
    () =>
      store.read("agent-1", "conversation-1")?.terminals[0]?.claim ===
      undefined,
  );
  expect(
    store
      .read("agent-1", "conversation-1")
      ?.terminals.map((terminal) => terminal.message.turn_id),
  ).toEqual(["turn-1"]);

  const listener = createRuntime();
  listener.connectionId = "conn-replacement";
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const sent: string[] = [];
  const transport: ListenerTransport = {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sent.push(payload),
  };
  const connection = openListenerConnection({
    runtime: listener,
    connectionId: "conn-replacement",
    writer: transport,
    options: {
      connectionId: "conn-replacement",
      wsUrl: "local://test",
      deviceId: "device",
      connectionName: "test",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    },
  });
  subscribeListenerConnection(listener, connection.id, {
    agent_id: "agent-1",
    conversation_id: "conversation-1",
  });
  markListenerConnectionInitialized(listener, connection.id, connection);

  replayPendingTurnFinishedToConnection(
    transport,
    runtime,
    connection.id,
    store,
  );
  await settleTurnOutput(runtime);
  replayPendingTurnFinishedToConnection(
    transport,
    runtime,
    connection.id,
    store,
  );
  await settleTurnOutput(runtime);

  const terminals = sent
    .map(
      (payload) =>
        JSON.parse(payload) as {
          type: string;
          turn_id?: string;
          idempotency_key?: string;
        },
    )
    .filter((message) => message.type === "turn_finished");
  expect(terminals).toHaveLength(1);
  expect(terminals[0]?.turn_id).toBe("turn-1");
  expect(terminals[0]?.idempotency_key).toBe(
    store.read("agent-1", "conversation-1")?.terminals[0]?.id,
  );
  expect(store.read("agent-1", "conversation-1")?.terminals).toHaveLength(1);
  expect(
    acknowledgeTurnFinished({
      agentId: "agent-1",
      conversationId: "conversation-1",
      connectionId: connection.id,
      idempotencyKey: terminals[0]?.idempotency_key ?? "",
      consumerId: "slack:agent-1",
      store,
    }),
  ).toBe(true);
  expect(store.read("agent-1", "conversation-1")).toBeNull();
});

test("process-style terminal recovery retains a terminal with no owner", async () => {
  const directory = temporaryDirectory();
  createTurnFinishedStore(turnRuleDirectory(directory)).put(
    "agent-1",
    "conversation-1",
    {
      type: "turn_finished",
      turn_id: "turn-process",
      stop_reason: "end_turn",
    },
  );

  const restartedStore = createTurnFinishedStore(turnRuleDirectory(directory));
  const listener = createRuntime();
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const transport: ListenerTransport = {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {
      throw new Error("no target should be selected");
    },
  };
  replayPendingTurnFinishedToConnection(
    transport,
    runtime,
    "missing-owner",
    restartedStore,
  );
  await Bun.sleep(0);

  expect(
    restartedStore
      .read("agent-1", "conversation-1")
      ?.terminals.map((terminal) => terminal.message.turn_id),
  ).toEqual(["turn-process"]);
});

test("an observer never receives or retires the authoritative owner's terminal", async () => {
  const store = createTurnFinishedStore(
    turnRuleDirectory(temporaryDirectory()),
  );
  const listener = createRuntime();
  listener.connectionId = "conn-owner";
  const runtime = getOrCreateScopedRuntime(
    listener,
    "agent-1",
    "conversation-1",
  );
  const ownerTransport: ListenerTransport = {
    kind: "local",
    bufferedAmount: 17 * 1024 * 1024,
    isOpen: () => true,
    send: () => {
      throw new Error("backpressured owner must not send");
    },
  };
  const observerPayloads: string[] = [];
  const observerTransport: ListenerTransport = {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => observerPayloads.push(payload),
  };
  for (const [connectionId, writer] of [
    ["conn-owner", ownerTransport],
    ["conn-observer", observerTransport],
  ] as const) {
    const connection = openListenerConnection({
      runtime: listener,
      connectionId,
      writer,
      options: {
        connectionId,
        wsUrl: "local://test",
        deviceId: "device",
        connectionName: connectionId,
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      },
    });
    subscribeListenerConnection(listener, connectionId, {
      agent_id: "agent-1",
      conversation_id: "conversation-1",
    });
    markListenerConnectionInitialized(listener, connectionId, connection);
  }
  runtime.activeConnectionId = "conn-owner";
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  finishListenerTurn(runtime, lease, {
    socket: ownerTransport,
    turnId: "turn-owner",
    stopReason: "end_turn",
    agentId: "agent-1",
    conversationId: "conversation-1",
    terminalConsumerIds: ["slack:agent-1"],
    turnFinishedStore: store,
    forgetWork: () => {},
  });
  await Bun.sleep(0);
  expect(
    observerPayloads.some((payload) => payload.includes("turn_finished")),
  ).toBe(false);
  expect(store.read("agent-1", "conversation-1")?.terminals).toHaveLength(1);

  suspendListenerConnection(listener, "conn-owner");
  await Bun.sleep(0);
  expect(store.read("agent-1", "conversation-1")?.terminals).toHaveLength(1);
});

test.each([
  { expiresOnCheck: 2, persisted: 0, boundary: "input journal" },
  { expiresOnCheck: 3, persisted: 1, boundary: "terminal store" },
])(
  "ownership expiry across the $boundary fence cannot emit or clean evidence",
  ({ expiresOnCheck, persisted }) => {
    const store = createTurnFinishedStore(
      turnRuleDirectory(temporaryDirectory()),
    );
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conversation-1",
    );
    const lease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });
    let checks = 0;
    let emitted = 0;
    let forgot = 0;

    const transition = finishListenerTurn(runtime, lease, {
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send: () => {
          emitted += 1;
        },
      },
      turnId: `claim-expiry-${expiresOnCheck}`,
      stopReason: "end_turn",
      agentId: "agent-1",
      conversationId: "conversation-1",
      terminalConsumerIds: ["slack:agent-1"],
      turnFinishedStore: store,
      canCommit: () => {
        checks += 1;
        return checks < expiresOnCheck;
      },
      forgetWork: () => {
        forgot += 1;
      },
    });

    expect(transition.finished).toBe(false);
    expect(store.read("agent-1", "conversation-1")?.terminals.length ?? 0).toBe(
      persisted,
    );
    expect(emitted).toBe(0);
    expect(forgot).toBe(0);
    expect(runtime.turnLifecycle.isCurrent(lease)).toBe(true);
  },
);

test("terminal replay identity survives an offline restart before 24 hours", () => {
  const directory = temporaryDirectory();
  const startedAt = Date.UTC(2026, 0, 1);
  setSystemTime(new Date(startedAt));
  const terminal = createTurnFinishedStore(turnRuleDirectory(directory)).put(
    "agent",
    "conversation",
    { type: "turn_finished", turn_id: "stable", stop_reason: "end_turn" },
    { connectionId: "owner", canRotate: false, lineageId: null },
  );

  setSystemTime(new Date(startedAt + TURN_FINISHED_REPLAY_TTL_MS - 1));
  const restarted = createTurnFinishedStore(turnRuleDirectory(directory));
  expect(restarted.read("agent", "conversation")?.terminals[0]?.id).toBe(
    terminal.id,
  );
});

test("durable terminals require every expected consumer and reject foreign ACKs", () => {
  const directory = temporaryDirectory();
  const store = createTurnFinishedStore(turnRuleDirectory(directory));
  const terminal = store.put(
    "agent",
    "conversation",
    {
      type: "turn_finished",
      turn_id: "batched-turn",
      stop_reason: "end_turn",
      terminal_consumer_ids: ["slack:agent", "linear:agent"],
    },
    { connectionId: "owner", canRotate: false, lineageId: null },
  );
  expect(
    store.claim("agent", "conversation", terminal.id, "owner"),
  ).not.toBeNull();
  expect(
    acknowledgeTurnFinished({
      agentId: "agent",
      conversationId: "conversation",
      connectionId: "owner",
      idempotencyKey: terminal.id,
      consumerId: "foreign:agent",
      store,
    }),
  ).toBe(false);
  expect(store.read("agent", "conversation")?.terminals).toHaveLength(1);
  expect(
    acknowledgeTurnFinished({
      agentId: "agent",
      conversationId: "conversation",
      connectionId: "owner",
      idempotencyKey: terminal.id,
      consumerId: "slack:agent",
      store,
    }),
  ).toBe(true);
  expect(
    store.read("agent", "conversation")?.terminals[0]?.acknowledgedConsumerIds,
  ).toEqual(["slack:agent"]);
  expect(
    acknowledgeTurnFinished({
      agentId: "agent",
      conversationId: "conversation",
      connectionId: "owner",
      idempotencyKey: terminal.id,
      consumerId: "slack:agent",
      store,
    }),
  ).toBe(true);
  expect(store.read("agent", "conversation")?.terminals).toHaveLength(1);
  expect(
    acknowledgeTurnFinished({
      agentId: "agent",
      conversationId: "conversation",
      connectionId: "owner",
      idempotencyKey: terminal.id,
      consumerId: "linear:agent",
      store,
    }),
  ).toBe(true);
  expect(store.read("agent", "conversation")).toBeNull();
});

test("delivery claims are atomic across stores and retain one stable identity", () => {
  const directory = temporaryDirectory();
  const first = createTurnFinishedStore(turnRuleDirectory(directory));
  const second = createTurnFinishedStore(turnRuleDirectory(directory));
  const terminal = first.put(
    "agent",
    "conversation",
    { type: "turn_finished", turn_id: "turn", stop_reason: "end_turn" },
    { connectionId: "owner", canRotate: false, lineageId: null },
  );
  expect(first.claim("agent", "conversation", terminal.id, "owner")?.id).toBe(
    terminal.id,
  );
  expect(
    second.claim("agent", "conversation", terminal.id, "owner"),
  ).toBeNull();
  expect(first.read("agent", "conversation")?.terminals[0]?.id).toBe(
    terminal.id,
  );
});

test("corrupt terminal records fail closed and are never overwritten", () => {
  const directory = temporaryDirectory();
  const recordPath = join(
    directory,
    `${encodeTurnFinishedScope("agent", "conversation")}.json`,
  );
  writeFileSync(recordPath, "{corrupt", { mode: 0o600 });
  const store = createTurnFinishedStore(directory);
  expect(() =>
    store.put("agent", "conversation", {
      type: "turn_finished",
      turn_id: "must-not-overwrite",
      stop_reason: "end_turn",
    }),
  ).toThrow();
  expect(readFileSync(recordPath, "utf8")).toBe("{corrupt");
});
