import { expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  toListenerConnection,
} from "@/websocket/listener/connection";
import { replaySubscribedConnectionState } from "@/websocket/listener/connection-state-sync";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import {
  commitAdmittedInput,
  createAcceptedInputDispositionLedger,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { emitProtocolV2Message } from "@/websocket/listener/protocol-outbound";
import {
  getActiveRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import { scheduleJournalQueueRefill } from "@/websocket/listener/scoped-queue-refill";
import { serializeInputAdmission } from "@/websocket/listener/state/input-output";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import {
  createCronOccurrenceLog,
  createOriginatorIntentLog,
} from "@/websocket/listener/state/journal-service-logs";
import {
  bindTurnJournal,
  journalTurns,
} from "@/websocket/listener/state/journal-turn-store";
import {
  ListenerStateStore,
  type StoreOptions,
} from "@/websocket/listener/state/listener-state-store";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";
import {
  retireTeleportTerminalProof,
  teleportReadyDeliveryGate,
} from "@/websocket/listener/teleport-terminal-transfer";
import { createTurnCheckpoint } from "@/websocket/listener/turn-checkpoint";
import { handleTurnFinishedAck } from "@/websocket/listener/turn-finished-ack";
import {
  createTurnFinishedStore,
  replayPendingTurnFinishedToConnection,
} from "@/websocket/listener/turn-finished-replay";
import { attachmentFor } from "./journal-values";

async function fixture(io?: StoreOptions["io"]) {
  const root = await mkdtemp(join(tmpdir(), "turn-store-"));
  const options = { configRoot: root, serverUrl: "test", io };
  const state = await ListenerStateStore.open(options);
  const unbind = bindTurnJournal(
    state,
    defaultInterruptedTurnDirectory(),
    defaultTurnFinishedDirectory(),
  );
  const listener = createRuntime();
  listener.connectionId = "conn-source";
  const ledger = createAcceptedInputDispositionLedger({
    persistentPath: join(root, "inputs"),
  });
  listener.acceptedInputDispositionLedger = ledger;
  await JournalInputLedger.attach(state, ledger);
  const runtime = getOrCreateScopedRuntime(listener, "agent", "A");
  const frames: { type: string; runtime: { conversation_id: string } }[] = [];
  const socket = {
    kind: "local" as const,
    bufferedAmount: 0,
    isOpen: () => true,
    send(data: string) {
      frames.push(JSON.parse(data));
    },
  };
  const id = listener.connectionId;
  openListenerConnection({
    runtime: listener,
    connectionId: id,
    writer: socket,
    options: {
      connectionId: id,
      connectionName: "Test",
      wsUrl: "ws://localhost",
      deviceId: "device",
      onConnected() {},
      onDisconnected() {},
      onError() {},
    },
  });
  const scope = (conversation_id: string) => ({
    agent_id: "agent",
    conversation_id,
  });
  for (const name of ["A", "B"])
    subscribeListenerConnection(listener, id, scope(name));
  markListenerConnectionInitialized(listener, id);
  runtime.activeConnectionId = id;
  return {
    state,
    runtime,
    options,
    listener,
    socket,
    id,
    frames,
    scope,
    async close() {
      unbind();
      try {
        await state.close();
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  };
}

test("a terminal and its ACK hold their own scope behind durable claims", async () => {
  let stall: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const f = await fixture({
    sync: async (file) => {
      await stall?.promise;
      await file.sync();
    },
  });
  const sync = spyOn(fs, "fsyncSync");
  const terminals = createTurnFinishedStore();
  try {
    stall = Promise.withResolvers<void>();
    const terminal = terminals.put(
      "agent",
      "A",
      {
        type: "turn_finished",
        turn_id: "finish",
        stop_reason: "end_turn",
        terminal_consumer_ids: ["device"],
      },
      {
        connectionId: f.id,
        canRotate: false,
        lineageId: null,
        terminalIdentity: "stable",
      },
    );
    replayPendingTurnFinishedToConnection(f.socket, f.runtime, f.id);
    const follow = (conv: string) =>
      emitProtocolV2Message(
        f.socket,
        f.runtime,
        { type: "sync_response", request_id: "sync", success: true },
        f.scope(conv),
        toListenerConnection(f.id),
      ).receipts[0]?.settlement;
    const a = follow("A");
    expect(await follow("B")).toBe("sent");
    expect(f.frames.map((x) => x.runtime.conversation_id)).toEqual(["B"]);
    stall.resolve();
    expect(await a).toBe("sent");
    expect(f.frames.map((x) => x.type)).toEqual([
      "sync_response",
      "turn_finished",
      "sync_response",
    ]);
    const promote = mock(
      (_scope?: { agentId: string | null; conversationId: string }) => 0,
    );
    const replay = mock(() => {});
    f.listener.promotePreparedInputTerminals = promote;
    stall = Promise.withResolvers<void>();
    const ack = handleTurnFinishedAck(
      f.listener,
      f.socket,
      f.id,
      {
        runtime: f.scope("A"),
        consumer_id: "device",
        idempotency_key: terminal.id,
      },
      { replay },
    );
    expect(promote).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    stall.resolve();
    await ack;
    expect(promote.mock.calls).toEqual([
      [{ agentId: "agent", conversationId: "A" }],
    ]);
    expect(replay).toHaveBeenCalledTimes(1);
    expect(terminals.read("agent", "A")).toBeNull();
    expect(sync).not.toHaveBeenCalled();
  } finally {
    stall?.resolve();
    sync.mockRestore();
    await f.close();
  }
});

test("clean scoped sync skips unopened neighbors and does not wait for their journal tail", async () => {
  const stall = Promise.withResolvers<void>();
  const f = await fixture({
    sync: async (file) => {
      await stall.promise;
      await file.sync();
    },
  });
  try {
    const other = getConversationRuntimeKey("agent", "unopened");
    const foreign = {
      table: "turns",
      key: other,
      scope: other,
      value: "unreadable neighbor",
    };
    const neighbor = {
      table: "terminals",
      scope: other,
      key: JSON.stringify([other, "foreign"]),
      value: "invalid unopened terminal",
    };
    const ticket = f.state.apply(f.state.revision, [foreign, neighbor]);
    const visit = spyOn(f.state, "rows");
    const promote = mock(() => 0);
    f.listener.promotePreparedInputTerminals = promote;
    expect(prepareScopeRead(f.listener, f.runtime)).toBeUndefined();
    await replaySubscribedConnectionState(
      f.listener,
      f.socket,
      f.runtime,
      f.scope("A"),
      { refreshGitContext: async () => {} },
    );
    expect(
      f.frames.some((frame) => frame.runtime.conversation_id === "A"),
    ).toBe(true);
    expect(f.state.revision).toBe(ticket.lsn);
    expect(f.state.read("turns", other)).toEqual(foreign);
    expect(f.state.read("terminals", neighbor.key)).toEqual(neighbor);
    expect(f.listener.conversationRuntimes.has(other)).toBe(false);
    expect(visit).not.toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
  } finally {
    stall.resolve();
    await f.close();
  }
});

test("turns and terminal claims retain separate owners when legacy scope strings coincide", async () => {
  const f = await fixture();
  try {
    const first = {
      agentId: "agent",
      conversationId: "left::conversation:right",
    };
    const second = {
      agentId: "agent::conversation:left",
      conversationId: "right",
    };
    const turns = createInterruptedTurnStore();
    const terminals = createTurnFinishedStore();
    const header = {
      runId: null,
      requestOtid: "first",
      workingDirectory: "/",
      results: [],
      toolCallIds: [],
    };
    turns.write({ ...header, ...first });
    const receiver = terminals.put(first.agentId, first.conversationId, {
      type: "turn_finished",
      turn_id: "one",
      stop_reason: "end_turn",
    });
    expect(turns.read(second.agentId, second.conversationId)).toBeNull();
    expect(
      terminals.claim(
        second.agentId,
        second.conversationId,
        receiver.id,
        "other",
      ),
    ).toBeNull();
    expect(prepareScopeRead(f.listener, second)).toBeUndefined();
    turns.write({ ...header, ...second, requestOtid: "second" });
    expect(turns.read(first.agentId, first.conversationId)?.requestOtid).toBe(
      "first",
    );
    expect(turns.list("scopes")).toEqual([first, second]);
    await f.state.checkpoint();
  } finally {
    await f.close();
  }
});

test("a queue refill waits for admission and only wakes the scope that freed capacity", async () => {
  const f = await fixture();
  const previous = getActiveRuntime();
  const release = Promise.withResolvers<void>();
  const woke = Promise.withResolvers<string | undefined>();
  const restore = mock(
    (_scope?: { agentId: string | null; conversationId: string }) => 1,
  );
  try {
    setActiveRuntime(f.listener);
    f.listener.restoreDurableQueuedInputs = restore;
    f.listener.scheduleRestoredQueuePumps = (key) => woke.resolve(key);
    const admission = serializeInputAdmission(
      f.listener,
      f.runtime.key,
      1,
      () => release.promise,
    );
    scheduleJournalQueueRefill(f.runtime, true);
    scheduleJournalQueueRefill(f.runtime, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(restore).not.toHaveBeenCalled();
    release.resolve();
    expect(await woke.promise).toBe(f.runtime.key);
    await admission;
    expect(restore.mock.calls).toEqual([
      [{ agentId: "agent", conversationId: "A" }],
    ]);
  } finally {
    release.resolve();
    setActiveRuntime(previous);
    await f.close();
  }
});

test("a failed after-effect checkpoint rejects the chain and never hands off its result", async () => {
  let fail = false;
  const f = await fixture({
    sync: async (file) => {
      if (fail) throw new Error("injected data-sync failure");
      await file.sync();
    },
  });
  try {
    const checkpoint = createTurnCheckpoint(
      f.runtime,
      { current: undefined },
      undefined,
    );
    await checkpoint(
      { toolCallIds: ["call"], unstartedToolCallIds: ["call"] },
      "before_tool_execution",
    );
    fail = true;
    const send = mock(() => {});
    const exact = {
      type: "tool" as const,
      tool_call_id: "call",
      status: "success" as const,
      tool_return: "done",
    };
    await expect(
      checkpoint({ results: [exact] }, "after_tool_execution").then(send),
    ).rejects.toThrow("data-sync failure");
    await expect(
      checkpoint({ results: [exact] }, "after_tool_execution").then(send),
    ).rejects.toThrow("data-sync failure");
    expect(send).not.toHaveBeenCalled();
  } finally {
    await expect(f.close()).rejects.toThrow("data-sync failure");
  }
});

test("large results survive lineage transitions, compaction and scope-local materialization", async () => {
  const f = await fixture();
  const store = createInterruptedTurnStore();
  const journal = journalTurns(f.state);
  const result = {
    type: "tool" as const,
    tool_call_id: "call",
    status: "success" as const,
    tool_return: "x".repeat(256 * 1024),
  };
  try {
    using _stage = await journal.values.stage([result]);
    const initial = store.write({
      agentId: "agent",
      conversationId: "A",
      runId: "run",
      requestOtid: "one",
      workingDirectory: "/",
      toolCallIds: ["call"],
      results: [result],
      recoveryClaimCompletion: { lineageId: "line", state: "running" },
    });
    if (!initial.revision) throw new Error("Missing initial revision");
    const successor = store.write(
      {
        ...initial,
        results: [],
        requestOtid: "two",
        recoveryClaimCompletion: {
          lineageId: "line",
          state: "running",
          independentSuccessor: true,
          effectRevision: initial.revision,
          effectResults: [result],
        },
      },
      initial.revision,
    );
    const prior = store.readRecoverySnapshot("agent", "A", "line");
    if (!prior) throw new Error("Missing lineage");
    expect(
      store.withRecoveryAuthority({
        agentId: "agent",
        conversationId: "A",
        lineageId: "line",
        expectedRevision: "stale",
        action() {
          throw new Error("stale authority ran");
        },
      }),
    ).toBe(false);
    const next = store.mergeSettledRecoveryResult({
      agentId: "agent",
      conversationId: "A",
      lineageId: "line",
      result,
    });
    expect(next.independentSuccessor).toBe(true);
    expect(store.read("agent", "A")?.revision).toBe(successor.revision);
    expect(
      [...f.state.scope("tool_results", f.runtime.key)].every(
        (r) => typeof r.value === "object",
      ),
    ).toBe(true);
    expect(
      String(f.state.read("turns", f.runtime.key)?.value).length,
    ).toBeLessThan(2048);
    await f.state.checkpoint();
    await f.state.close();
    const recovered = await ListenerStateStore.open(f.options);
    try {
      const restored = journalTurns(recovered);
      const read = spyOn(recovered.values, "read");
      expect(restored.materialize("unused")).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      const one = restored.materialize(f.runtime.key);
      expect(restored.materialize(f.runtime.key)).toBe(one);
      await one;
      const sidecar = restored.turns
        .reader("agent", "A")
        .sidecar("agent", "A", "line");
      expect(sidecar?.exactResults?.[0]).toEqual(result);
    } finally {
      await recovered.close();
    }
  } finally {
    await f.close();
  }
});

test("service log operations share a commit ticket with scoped listener rows", async () => {
  const f = await fixture();
  try {
    const intents = createOriginatorIntentLog(f.state);
    const occurrences = createCronOccurrenceLog(f.state);
    const intent = { floor: 2, retiringTo: "terminal" as const, at: 123 };
    const occurrence = {
      taskId: "task",
      state: "claimed" as const,
      text: "wake",
      at: new Date(123).toISOString(),
      id: "tick",
      agentId: "agent",
      conversationId: "A",
      trigger: "automatic" as const,
    };
    const ticket = f.state.apply(f.state.revision, [
      intents.putOp("run", intent),
      occurrences.putOp("tick", occurrence, f.runtime.key),
    ]);
    await intents.durable(ticket);
    await f.state.close();
    const state = await ListenerStateStore.open(f.options);
    try {
      const log = createCronOccurrenceLog(state);
      expect([...createOriginatorIntentLog(state).entries()]).toEqual([
        ["run", intent],
      ]);
      expect(log.read("tick")).toEqual(occurrence);
      await log.durable(log.apply([log.removeOp("tick")]));
      expect(log.read("tick")).toBeUndefined();
    } finally {
      await state.close();
    }
  } finally {
    await f.close();
  }
});

test("starting a successor preserves the predecessor input, actor and request identity", async () => {
  const f = await fixture();
  try {
    const turns = createInterruptedTurnStore();
    turns.write({
      agentId: "agent",
      conversationId: "A",
      runId: "previous-run",
      requestOtid: "previous-otid",
      workingDirectory: "/previous",
      toolCallIds: ["call"],
      results: [],
      actingUserId: "previous-actor",
      durableInputIdentities: [{ domain: "input", id: "previous" }],
      terminalConsumerIds: ["previous-consumer"],
      recoveryClaimCompletion: { lineageId: "lineage", state: "running" },
    });
    const identity = { domain: "input" as const, id: "current" };
    const reservation = reserveInputDisposition(f.runtime, identity);
    if (reservation.kind !== "reserved")
      throw new Error("Input reservation failed");
    expect(
      await commitAdmittedInput(f.runtime, reservation.reservation, "started", {
        incoming: {
          type: "message",
          messages: [
            { role: "user", content: "current", otid: "current-otid" },
          ],
          terminalConsumerIds: ["current-consumer"],
        },
      }),
    ).toBe(true);
    const current = turns.read("agent", "A");
    expect(current?.requestOtid).toBe("current-otid");
    expect(current?.runId).toBeNull();
    expect(current?.actingUserId).toBeUndefined();
    expect(current?.durableInputIdentities).toEqual([identity]);
    expect(current?.terminalConsumerIds).toEqual(["current-consumer"]);
    const previous = turns.readRecoverySnapshot(
      "agent",
      "A",
      "lineage",
    )?.record;
    expect(previous?.requestOtid).toBe("previous-otid");
    expect(previous?.runId).toBe("previous-run");
    expect(previous?.actingUserId).toBe("previous-actor");
    expect(previous?.durableInputIdentities).toEqual([
      { domain: "input", id: "previous" },
    ]);
  } finally {
    await f.close();
  }
});

test("reusing a tool call id never retargets retained evidence to a newer result", async () => {
  const f = await fixture();
  const turns = createInterruptedTurnStore();
  const state = f.state;
  try {
    const header = {
      agentId: "agent",
      conversationId: "A",
      runId: "run",
      requestOtid: "otid",
      workingDirectory: "/",
      toolCallIds: ["call"],
    };
    const make = (text: string) => ({
      type: "tool" as const,
      tool_call_id: "call",
      status: "success" as const,
      tool_return: text,
    });
    const first = make("x".repeat(100_000));
    using _stage = await journalTurns(state).values.stage([first]);
    turns.write({ ...header, results: [first] });
    const saved = turns.read("agent", "A")?.results[0];
    if (!saved) throw new Error("Missing first result");
    turns.write({ ...header, results: [make("second")] });
    turns.write({ ...header, results: [make("third")] });
    turns.write({ ...header, results: [saved] });
    await state.durable(state.scopeTicket(f.runtime.key));
    expect(turns.read("agent", "A")?.results).toEqual([first]);
    await state.close();
    const reopened = await ListenerStateStore.open(f.options);
    try {
      const journal = journalTurns(reopened);
      await journal.materialize(f.runtime.key);
      expect(journal.turns.reader("agent", "A").main()?.results).toEqual([
        first,
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
});

test("a corrupt lineage attachment quarantines its ownership without blocking other scopes", async () => {
  const f = await fixture();
  const state = f.state;
  try {
    const turns = createInterruptedTurnStore();
    const main = {
      agentId: "agent",
      conversationId: "A",
      runId: "run",
      requestOtid: "otid",
      workingDirectory: "/",
      toolCallIds: [],
      results: [],
    };
    turns.write(main);
    turns.write({ ...main, conversationId: "B" });
    const evidence = {
      type: "tool" as const,
      tool_call_id: "call",
      status: "success" as const,
      tool_return: "x".repeat(100_000),
    };
    const journal = journalTurns(state);
    using _stage = await journal.values.stage([evidence]);
    journal.turns.transact("agent", "A", (rows) =>
      rows.putSidecar({
        ...main,
        revision: "sidecar",
        sourceMainRevision: "prior",
        lineageId: "prior",
        state: "retired",
        results: [evidence],
      }),
    );
    const ref = state.scope("tool_results", f.runtime.key).next().value?.value;
    if (!ref || typeof ref === "string")
      throw new Error("Missing staged attachment");
    await state.close();
    await rm(join(state.values.directory, ref.sha256));
    const next = await ListenerStateStore.open(f.options);
    const directory = join(f.options.configRoot, "reopened-turns");
    const release = bindTurnJournal(next, directory);
    try {
      const recovered = createInterruptedTurnStore(directory);
      const ownership = recovered.listDurableInputOwnership();
      expect(
        ownership.find((row) => row.conversationId === "A")?.quarantined,
      ).toBe(true);
      expect(
        ownership.find((row) => row.conversationId === "B")?.quarantined,
      ).toBe(false);
      expect(recovered.read("agent", "B")?.requestOtid).toBe("otid");
    } finally {
      release();
      await next.close();
    }
  } finally {
    await f.close();
  }
});

test("superseding the teleport before sync preserves its suppressed terminal and fences the old frame", async () => {
  let stall: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const f = await fixture({
    sync: async (file) => {
      await stall?.promise;
      await file.sync();
    },
  });
  try {
    const turns = createInterruptedTurnStore();
    const terminals = createTurnFinishedStore();
    const pending = {
      agentId: "agent",
      conversationId: "A",
      teleportId: "move",
      connectionId: f.id,
      requestedAt: 0,
      drainAcceptedInputs: false,
      activeTurn: true,
    };
    const connection = f.listener.connections.get(f.id);
    if (!connection) throw new Error("Missing connection");
    stall = Promise.withResolvers<void>();
    const record = turns.write({
      agentId: "agent",
      conversationId: "A",
      runId: "run",
      requestOtid: "otid",
      workingDirectory: "/",
      toolCallIds: [],
      results: [],
      teleport: {
        teleportId: "move",
        connectionId: f.id,
        activeTurn: true,
        ready: true,
        committedRevision: "intent",
      },
    });
    const proof = terminals.put(
      "agent",
      "A",
      { type: "turn_finished", turn_id: "suppressed", stop_reason: "end_turn" },
      {
        connectionId: f.id,
        canRotate: false,
        lineageId: null,
        interruptedRevision: "intent",
      },
    );
    const gate = teleportReadyDeliveryGate(
      f.listener,
      pending,
      connection,
      true,
    );
    retireTeleportTerminalProof(record, "intent");
    expect(terminals.read("agent", "A")?.terminals[0]?.id).toBe(proof.id);
    turns.write({ ...record, teleport: undefined }, record.revision);
    stall.resolve();
    await gate.ready;
    expect(gate.claim?.()).toBe(false);
    expect(terminals.read("agent", "A")?.terminals[0]?.id).toBe(proof.id);
    expect(f.frames).toHaveLength(0);
  } finally {
    stall?.resolve();
    await f.close();
  }
});

function largeResult() {
  return {
    type: "tool" as const,
    tool_call_id: "call",
    status: "success" as const,
    tool_return: "result".repeat(16000),
  };
}

test("a lost checkpoint lease releases staged evidence without reclaiming another writer's identical result", async () => {
  const f = await fixture();
  const held = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const evidence = largeResult();
  const ref = attachmentFor(Buffer.from(JSON.stringify(evidence)));
  const winner = createTurnCheckpoint(
    f.runtime,
    undefined,
    undefined,
    async () => {
      held.resolve();
      await finish.promise;
      createInterruptedTurnStore().write({
        agentId: "agent",
        conversationId: "A",
        runId: "run",
        requestOtid: "first",
        workingDirectory: "/",
        toolCallIds: ["call"],
        results: [evidence],
      });
    },
  );
  const loser = createTurnCheckpoint(f.runtime, undefined, undefined, () => {
    throw new Error("stale write");
  });
  const other = { ...evidence, tool_call_id: "other" };
  const abandoned = attachmentFor(Buffer.from(JSON.stringify(other)));
  const winning = winner({ results: [evidence] }, "after_tool_execution");
  try {
    await Promise.race([held.promise, winning]);
    await expect(
      loser(
        { results: [{ ...evidence }, other] },
        "after_tool_execution",
        () => false,
      ),
    ).rejects.toThrow("execution lease");
    await f.state.checkpoint();
    expect(await readdir(f.state.values.directory)).toEqual([ref.sha256]);
    expect(f.state.values.has(abandoned)).toBe(false);
    expect(f.state.values.has(ref)).toBe(true);
    finish.resolve();
    await winning;
    expect(f.state.rowCount("tool_results")).toBe(1);
  } finally {
    finish.resolve();
    await winning.finally(() => f.close());
  }
});

test("tool evidence staging releases the ENOSPC reserve before the next checkpoint on the chain", async () => {
  const full = Object.assign(new Error("staging full"), { code: "ENOSPC" });
  const release = mock(async (error: unknown) => error === full);
  const f = await fixture({ releaseReserve: release });
  const staging = spyOn(f.state.values, "prepareJson").mockRejectedValueOnce(
    full,
  );
  try {
    const checkpoint = createTurnCheckpoint(
      f.runtime,
      { current: undefined },
      undefined,
    );
    const result = largeResult();
    const first = checkpoint(
      { runId: "run", toolCallIds: ["call"], results: [result] },
      "after_tool_execution",
    );
    const next = checkpoint({ runId: "next" }, "run_observed");
    await Promise.all([first, next]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(full);
    expect(staging).toHaveBeenCalledTimes(2);
    expect(createInterruptedTurnStore().read("agent", "A")).toMatchObject({
      runId: "next",
      results: [result],
    });
  } finally {
    staging.mockRestore();
    await f.close();
  }
});
