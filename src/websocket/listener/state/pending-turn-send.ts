import type { getBackend } from "@/backend";
import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import { resolveRecordedRunId } from "@/websocket/listener/recorded-run-resolution";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import {
  journalTurnScope,
  turnCommitTicket,
} from "@/websocket/listener/state/turn-scope";
import type { TurnLease } from "@/websocket/listener/turn-lifecycle";
import {
  writeRecoveryLineageSnapshot,
  writeTurnRecord,
} from "@/websocket/listener/turn-record-rules";
import type { ConversationRuntime } from "@/websocket/listener/types";

export function authorizeTurnSend(
  runtime: ConversationRuntime,
  otid: string | null | undefined,
  lineage?: string,
) {
  const state = runtime.listener.acceptedInputDispositionLedger?.journal?.store;
  if (!state || !runtime.agentId) return;
  const scope = journalTurnScope(runtime.agentId, runtime.conversationId);
  const journal = journalTurns(state);
  const plan = journal.plan(scope, (rows) => {
    const main = rows.main();
    if (!main) return;
    const marker = main.recoveryClaimCompletion;
    if (lineage && marker?.lineageId !== lineage)
      throw new Error("Recovery lineage changed before turn send");
    const sidecar = lineage && marker?.independentSuccessor;
    const effect = sidecar
      ? rows.sidecar(main.agentId, main.conversationId, lineage)
      : main;
    const pending = effect?.pendingSend;
    if (!pending || !effect) return;
    if (typeof otid !== "string" || !otid)
      throw new Error("Pending turn send requires an OTID");
    if (pending.phase === "dispatching" && pending.otid === otid) return;
    const pendingSend = { ...pending, phase: "dispatching" as const, otid };
    if ("lineageId" in effect) rows.putSidecar({ ...effect, pendingSend });
    else rows.putMain({ ...effect, pendingSend });
  });
  if (plan.ops.length) {
    const ticket = state.apply(plan.revision, plan.ops);
    plan.installed();
    return state.durable(ticket);
  }
  return state.pendingDurability(scope, runtime.key);
}

export function unsentPredecessor(
  record: InterruptedTurnRecord,
): InterruptedTurnRecord | null {
  const pending = record.pendingSend;
  if (!pending || pending.phase !== "prepared")
    throw new Error("Unresolved backend send ownership");
  if (pending.predecessor)
    return {
      ...record,
      durableInputIdentities: pending.predecessor.durableInputIdentities,
      terminalConsumerIds: pending.predecessor.terminalConsumerIds,
      routingContexts: pending.predecessor.routingContexts,
      mcpOriginatorIds: pending.predecessor.mcpOriginatorIds,
      actingUserId: pending.predecessor.actingUserId,
      pendingSend: undefined,
    };
  if (
    record.runId ||
    record.toolCallIds.length ||
    record.results.length ||
    record.teleport ||
    record.recoveryClaimCompletion
  )
    throw new Error("Pending input has independent turn evidence");
  return null;
}

export async function recoverPendingSend(
  runtime: ConversationRuntime,
  record: InterruptedTurnRecord,
  backend: ReturnType<typeof getBackend>,
  current: () => boolean,
  scopeCurrent: () => boolean,
): Promise<"changed" | "deferred" | undefined> {
  const pending = record.pendingSend;
  const ledger = runtime.listener.acceptedInputDispositionLedger.journal;
  if (!pending || !ledger) return;
  const { store } = ledger,
    journal = journalTurns(store);
  const scope = journalTurnScope(record.agentId, record.conversationId);
  let observed: string | undefined;
  if (pending.phase === "dispatching") {
    const resolution = await resolveRecordedRunId(
      backend,
      { ...record, runId: null, requestOtid: pending.otid },
      [],
      runtime,
    );
    if (!current() || resolution.status === "deferred") return "deferred";
    if (resolution.status === "found") observed = resolution.runId;
  }
  if (!current()) return "deferred";
  const marker = record.recoveryClaimCompletion;
  const isSidecar = marker?.independentSuccessor;
  const plan = journal.plan(scope, (rows) => {
    const main = rows.main();
    if (!main) throw new Error("Missing pending turn");
    const sidecar = isSidecar
      ? rows.sidecar(record.agentId, record.conversationId, marker.lineageId)
      : null;
    const next = observed
      ? {
          ...record,
          pendingSend: undefined,
          requestOtid: pending.otid,
          runId: observed,
        }
      : unsentPredecessor({
          ...record,
          pendingSend: { ...pending, phase: "prepared" },
        });
    if (isSidecar) {
      if (!sidecar || !next) throw new Error("Missing pending turn lineage");
      writeRecoveryLineageSnapshot(rows, {
        agentId: record.agentId,
        conversationId: record.conversationId,
        lineageId: sidecar.lineageId,
        expectedSidecarRevision: sidecar.revision,
        update: {
          pendingSend: undefined,
          requestOtid: next.requestOtid,
          runId: next.runId,
          durableInputIdentities: next.durableInputIdentities ?? [],
          terminalConsumerIds: next.terminalConsumerIds ?? [],
          routingContexts: next.routingContexts ?? [],
          mcpOriginatorIds: next.mcpOriginatorIds,
          actingUserId: next.actingUserId,
        },
      });
    } else if (next) writeTurnRecord(rows, next, main.revision);
    else rows.removeMain();
  });
  const claims = new Map<string, number | undefined>();
  if (!observed)
    for (const identity of pending.identities) {
      const key = dispositionKey(runtime.key, identity);
      claims.set(
        key,
        runtime.listener.acceptedInputDispositionLedger.entries.get(key)
          ?.generation,
      );
    }
  ledger.returnQueuedInputs(runtime.key, claims, plan);
  await store.durable(turnCommitTicket(store, runtime));
  if (!scopeCurrent()) return "deferred";
  if (claims.size) await runtime.listener.restoreDurableQueuedInputs?.(runtime);
  return scopeCurrent() ? "changed" : "deferred";
}

export function gateTurnDispatch(
  runtime: ConversationRuntime,
  lease: TurnLease,
  otid: string | null | undefined,
  lineage?: string,
  guard?: () => boolean,
) {
  if (!runtime.listener.acceptedInputDispositionLedger?.journal) return;
  function assertCurrent() {
    if (
      !runtime.turnLifecycle.isCurrent(lease) ||
      lease.signal.aborted ||
      guard?.() === false
    )
      throw new Error("Turn send lost its lease");
  }
  assertCurrent();
  return authorizeTurnSend(runtime, otid, lineage)?.then(assertCurrent);
}
