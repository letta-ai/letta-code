import assert from "node:assert/strict";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { fsyncDirectory } from "@/websocket/listener/durable-file-lock";
import {
  commitInputDisposition,
  createAcceptedInputDispositionLedger,
  durableTransaction,
  markQueuedInputDispositionsStarted,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import {
  prepareInputTerminal,
  quarantinePreparedTerminalAuthority,
} from "@/websocket/listener/input-terminal-journal";
import { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { createRecoveryLineageSidecarAccess } from "@/websocket/listener/recovery-lineage-sidecar";
import { createTurnFinishedStore } from "@/websocket/listener/turn-finished-replay";
import { finishListenerTurn } from "@/websocket/listener/turn-terminal";

const [action, ledger, turns, terminals] = process.argv.slice(2);
if (!ledger || !turns || !terminals)
  throw new Error("Expected legacy store paths");
const listener = createRuntime();
listener.acceptedInputDispositionLedger = createAcceptedInputDispositionLedger({
  persistentPath: ledger,
});
const agentId = "agent-test",
  conversationId = "conv-legacy";
const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
function writeTurn() {
  return createInterruptedTurnStore(turns).write({
    agentId,
    conversationId: "conv-record",
    runId: "run-test",
    workingDirectory: "/project",
    toolCallIds: ["call"],
    requestOtid: "first",
    results: [
      {
        type: "tool",
        tool_call_id: "call",
        status: "success",
        tool_return: "x".repeat(80000),
      },
    ],
  });
}

function putTerminal() {
  return createTurnFinishedStore(terminals).put(agentId, conversationId, {
    type: "turn_finished",
    turn_id: "legacy-terminal",
    stop_reason: "end_turn",
    terminal_consumer_ids: ["consumer"],
  });
}

function assertFencedRead(read: () => unknown) {
  try {
    assert.equal(read(), null);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
  }
}

function accept(id: string, disposition: "queued" | "started") {
  const identity = { domain: "input" as const, id };
  const held = reserveInputDisposition(runtime, identity);
  assert.equal(held.kind, "reserved");
  assert.ok(
    commitInputDisposition(runtime, held.reservation, disposition, {
      incoming: {
        type: "message",
        agentId,
        conversationId,
        messages: [
          { role: "user", content: id, client_message_id: id, otid: id },
        ],
      },
    }),
  );
  return identity;
}
if (action === "seed") {
  accept("legacy-input", "queued");
  const ambiguous = accept("legacy-quarantine", "started");
  const scope = { agentId, conversationId };
  assert.ok(
    prepareInputTerminal(runtime, [ambiguous], {
      scope,
      message: {
        type: "turn_finished",
        turn_id: "ambiguous",
        stop_reason: "end_turn",
      },
      owner: {
        connectionId: null,
        canRotate: false,
        lineageId: null,
        recoveryLineageId: "lineage",
        interruptedRevision: "revision",
      },
    }),
  );
  assert.ok(
    quarantinePreparedTerminalAuthority(listener, scope, {
      recoveryLineageId: "lineage",
      interruptedRevision: "revision",
      authorityRevision: "authority",
    }),
  );
  const record = writeTurn();
  assert.ok(record?.revision);
  createRecoveryLineageSidecarAccess({
    directory: turns,
    syncDirectory: fsyncDirectory,
  }).write({
    revision: "sidecar",
    agentId,
    conversationId: "conv-record",
    lineageId: "lineage",
    sourceMainRevision: record.revision,
    state: "running",
    runId: "run-test",
    workingDirectory: "/project",
    requestOtid: "first",
    toolCallIds: [],
    results: [],
  });
  const terminal = putTerminal();
  assert.ok(
    createTurnFinishedStore(terminals).claim(
      agentId,
      conversationId,
      terminal.id,
      "conn-legacy",
      "claim-token",
    ),
  );
} else if (action === "lock-names" || action === "late-checkpoint") {
  const files = createInterruptedTurnStore(turns);
  const prev = files.readOrThrow(agentId, "conv-record");
  assert.ok(prev);
  if (action === "lock-names") {
    const record = files.write({
      ...prev,
      revision: undefined,
      conversationId: "conv.json.lock-backup",
    });
    assert.ok(record);
  } else {
    assert.ok(
      files.write({ ...prev, runId: "later-checkpoint" }, prev.revision),
    );
  }
} else if (action === "fenced") {
  assert.throws(
    () =>
      durableTransaction(ledger, () => ({ result: undefined, changed: false })),
    /Invalid accepted-input disposition store/,
  );
  assertFencedRead(() =>
    createInterruptedTurnStore(turns).readOrThrow(agentId, "conv-record"),
  );
  assertFencedRead(() =>
    createTurnFinishedStore(terminals).readOrThrow(agentId, conversationId),
  );
  assert.throws(writeTurn);
  assert.throws(putTerminal);
} else if (action === "complete") {
  const store = createTurnFinishedStore(terminals);
  for (const id of ["legacy-input", "journal-input"]) {
    const identity = { domain: "input" as const, id };
    assert.equal(reserveInputDisposition(runtime, identity).kind, "duplicate");
    assert.ok(markQueuedInputDispositionsStarted(runtime, [identity]));
    const lease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: "/project",
    });
    const result = finishListenerTurn(runtime, lease, {
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send() {},
      },
      turnId: id,
      stopReason: "end_turn",
      agentId,
      conversationId,
      terminalConsumerIds: ["consumer"],
      durableInputIdentities: [identity],
      turnFinishedStore: store,
      forgetWork() {},
    });
    assert.ok(result.finished);
  }
  const finished =
    store
      .readOrThrow(agentId, conversationId)
      ?.terminals.map((t) => t.message.turn_id) ?? [];
  for (const id of [
    "legacy-terminal",
    "journal-terminal",
    "legacy-input",
    "journal-input",
  ])
    assert.ok(finished.includes(id), id);
  const completed = durableTransaction(ledger, (data) => ({
    result: Object.values(data.entries).filter(
      (row) => row.replayCompleted && !row.legacyAuthorityQuarantine,
    ).length,
    changed: false,
  }));
  assert.equal(completed, 2);
} else throw new Error("Unknown legacy fixture action");
