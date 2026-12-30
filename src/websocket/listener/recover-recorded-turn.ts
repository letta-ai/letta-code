import { getBackend } from "@/backend";
import { debugWarn } from "@/utils/debug";
import type {
  RecordedRecovery,
  RecoveryDependencies,
} from "@/websocket/listener/recorded-recovery-context";
import { recoverPendingCompletion } from "@/websocket/listener/recover-pending-completion";
import { recoverRunOutcome } from "@/websocket/listener/recover-run-outcome";
import { recoverTeleportRecord } from "@/websocket/listener/recover-teleport-record";
import { runJournalExecutor } from "@/websocket/listener/state/journal-executors";
import { recoverPendingSend } from "@/websocket/listener/state/pending-turn-send";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import { usesDurableTurns } from "@/websocket/listener/state/turn-directories";
import { journalTurnScope } from "@/websocket/listener/state/turn-scope";
import {
  getOrCreateScopedRuntime,
  promotePreparedInputTerminals,
} from "./conversation-runtime";
import { hasCompletedInputTerminalRevision } from "./input-terminal-evidence";
import { hasPreparedInputTerminalRevision } from "./input-terminal-journal";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import {
  canRecoverConversation,
  finishRecoveryRetries,
  MAX_RECOVERY_FAILURES,
  recoveryRetryCount,
  recoveryRetryDelay,
} from "./recovery-ownership";
import {
  getActiveRuntime,
  getConversationRuntimeKey,
  withRecordedRecovery,
} from "./runtime";
import { runScopedRecovery, visitRecoveryScopes } from "./scoped-recovery";
import { createTurnFinishedStore } from "./turn-finished-replay";
import type { ConversationRuntime, ListenerRuntime } from "./types";
export function scheduleRecordedTurnRecovery(
  listener: ListenerRuntime,
  recover = recoverRecordedTurns,
  retryDelayMs = 5000,
): void {
  if (scheduledRecoveries.has(listener)) return;
  scheduledRecoveries.add(listener);
  setImmediate(() => {
    scheduledRecoveries.delete(listener);
    if (listener !== getActiveRuntime() || listener.intentionallyClosed) return;
    if (recovering.has(listener)) {
      pendingRecoveries.add(listener);
      return;
    }
    void recover(listener).catch((error) => {
      debugWarn("recovery", "Recorded restart recovery failed", error);
      if (listener !== getActiveRuntime() || listener.intentionallyClosed)
        return;
      const previous = retryTimers.get(listener);
      if (previous) clearTimeout(previous);
      const timer = setTimeout(() => {
        retryTimers.delete(listener);
        scheduleRecordedTurnRecovery(listener, recover, retryDelayMs);
      }, retryDelayMs);
      retryTimers.set(listener, timer);
      timer.unref();
    });
  });
}

const scheduledRecoveries = new WeakSet<ListenerRuntime>();
const recovering = new WeakMap<
  ListenerRuntime,
  ListenerRuntime["connectionGeneration"]
>();
const pendingRecoveries = new WeakSet<ListenerRuntime>();
const retryTimers = new WeakMap<
  ListenerRuntime,
  ReturnType<typeof setTimeout>
>();
export async function recoverRecordedTurns(
  listener: ListenerRuntime,
  deps: RecoveryDependencies = {},
  scope?: { agentId: string | null; conversationId: string },
): Promise<void> {
  if (!usesDurableTurns(listener) || listener.intentionallyClosed) return;
  const generation = listener.connectionGeneration;
  if (
    !scope &&
    recovering.has(listener) &&
    recovering.get(listener) === generation
  ) {
    pendingRecoveries.add(listener);
    return;
  }
  if (!scope) {
    recovering.set(listener, generation);
    const timer = retryTimers.get(listener);
    if (timer) clearTimeout(timer);
    retryTimers.delete(listener);
  }
  const store = deps.store ?? createInterruptedTurnStore();
  const terminalStore = deps.terminalStore ?? createTurnFinishedStore();
  const canRecover = deps.canRecover ?? canRecoverConversation;
  const baseDelay = deps.retryDelayMs ?? 5000;
  const visit = async (
    target: {
      agentId: string | null;
      conversationId: string;
    },
    initialDelay?: number,
  ) => {
    const { agentId, conversationId } = target;
    const key = getConversationRuntimeKey(agentId, conversationId);
    const failures = recoveryRetryCount(listener, key);
    if (failures >= MAX_RECOVERY_FAILURES) return;
    const terminal = () => {
      if (listener.connectionGeneration === generation)
        finishRecoveryRetries(listener, key);
    };
    await runScopedRecovery(
      listener,
      JSON.stringify([generation, key]),
      failures > 0,
      baseDelay,
      async () => {
        if (
          listener.connectionGeneration !== generation ||
          listener.intentionallyClosed ||
          !agentId ||
          recoveryRetryCount(listener, key) >= MAX_RECOVERY_FAILURES
        )
          return null;
        const readable = prepareScopeRead(listener, target, true);
        if (readable) await readable;
        if (
          listener.connectionGeneration !== generation ||
          listener.intentionallyClosed
        )
          return null;
        const record = store.read(agentId, conversationId);
        if (!record) {
          terminal();
          return null;
        }
        const attempt: RecordedRecovery["attempt"] = {};
        const deferred = await runJournalExecutor(listener, () =>
          recoverRecord(record, attempt),
        );
        if (listener.connectionGeneration !== generation) return null;
        if (deferred)
          return recoveryRetryDelay(listener, key, baseDelay, attempt.claim);
        if (!attempt.detached && !store.read(agentId, conversationId)) {
          terminal();
          listener.scheduleRestoredQueuePumps?.(key);
        }
        return null;
      },
      { initialDelay, scheduleRetry: deps.scheduleRetry },
    );
    async function recoverRecord(
      record: NonNullable<ReturnType<typeof store.read>>,
      attempt: RecordedRecovery["attempt"],
    ): Promise<boolean> {
      if (record.revision) {
        const scope = {
          agentId: record.agentId,
          conversationId: record.conversationId,
        };
        if (
          hasPreparedInputTerminalRevision(listener, scope, record.revision)
        ) {
          promotePreparedInputTerminals(listener, terminalStore, scope);
          if (
            hasPreparedInputTerminalRevision(listener, scope, record.revision)
          ) {
            return true;
          }
        }
        if (
          !record.teleport &&
          !record.teleportId &&
          !record.recoveryClaimCompletion &&
          (hasCompletedInputTerminalRevision(
            listener,
            getConversationRuntimeKey(record.agentId, record.conversationId),
            record.durableInputIdentities ?? [],
            record.revision ?? null,
          ) ||
            terminalStore
              .read(record.agentId, record.conversationId)
              ?.terminals.some(
                (terminal) =>
                  terminal.owner.interruptedRevision === record.revision,
              ))
        ) {
          return !store.remove(
            record.agentId,
            record.conversationId,
            record.revision,
          );
        }
      }
      const runtime = getOrCreateScopedRuntime(
        listener,
        record.agentId,
        record.conversationId,
      );
      return withRecordedRecovery(runtime, (owner) =>
        recoverOnRuntime(runtime, record, owner, attempt),
      );
    }
    async function recoverOnRuntime(
      runtime: ConversationRuntime,
      record: NonNullable<ReturnType<typeof store.read>>,
      recoveryOwner: symbol,
      attempt: RecordedRecovery["attempt"],
    ): Promise<boolean> {
      const runningCompletion = record.recoveryClaimCompletion;
      const recoverySnapshot = runningCompletion?.independentSuccessor
        ? store.readRecoverySnapshot(
            record.agentId,
            record.conversationId,
            runningCompletion.lineageId,
          )
        : null;
      if (runningCompletion?.independentSuccessor && !recoverySnapshot) {
        return true;
      }
      const recoveryRecord = recoverySnapshot?.record ?? record;
      const terminalAuthority =
        recoverySnapshot && runningCompletion
          ? {
              revisionToken: recoverySnapshot.revisionToken,
              lineageId: runningCompletion.lineageId,
            }
          : undefined;
      const recordKey = journalTurnScope(record.agentId, record.conversationId);
      const original = store.journal?.state.read("turns", recordKey);
      const scopeCurrent = () =>
        runtime.turnLifecycle.isRecovering(recoveryOwner) &&
        !listener.intentionallyClosed &&
        listener.connectionGeneration === generation &&
        listener.conversationRuntimes.get(runtime.key) === runtime &&
        (!store.journal || store.journal.state.lease.isHeld);
      const unchanged = () =>
        scopeCurrent() &&
        (original
          ? store.journal?.state.read("turns", recordKey) === original
          : store.read(record.agentId, record.conversationId)?.revision ===
            record.revision) &&
        (recoverySnapshot === null ||
          store.readRecoverySnapshot(
            record.agentId,
            record.conversationId,
            runningCompletion?.lineageId ?? "",
          )?.revisionToken === recoverySnapshot.revisionToken);
      if (!(await canRecover(runtime)) || !unchanged()) {
        return true;
      }
      let retryQueued = false;
      const retry = () => {
        if (!attempt.detached || retryQueued) return;
        retryQueued = true;
        setImmediate(() => {
          if (
            getActiveRuntime() !== listener ||
            listener.intentionallyClosed ||
            listener.connectionGeneration !== generation
          )
            return;
          const delay = attempt.claim
            ? recoveryRetryDelay(listener, key, baseDelay, attempt.claim)
            : undefined;
          void visit(target, delay).catch((error) =>
            debugWarn(
              "recovery",
              "Scoped recorded turn recovery failed",
              error,
            ),
          );
        });
      };
      const context: RecordedRecovery = {
        listener,
        deps,
        runtime,
        store,
        terminalStore,
        record,
        recoveryRecord,
        recoveryOwner,
        runningCompletion,
        recoverySnapshot,
        terminalAuthority,
        unchanged,
        scopeCurrent,
        retry,
        terminal,
        attempt,
      };
      try {
        if (recoveryRecord.pendingSend) {
          const outcome = await recoverPendingSend(
            runtime,
            recoveryRecord,
            deps.backend ?? getBackend(),
            unchanged,
            scopeCurrent,
          );
          if (outcome === "deferred") return true;
          if (outcome === "changed") {
            const fresh = store.read(record.agentId, record.conversationId);
            return fresh ? recoverRecord(fresh, attempt) : false;
          }
        }
        const pending = await recoverPendingCompletion(context);
        if (pending !== undefined) return pending;
        if (!unchanged()) return true;
        const teleport = await recoverTeleportRecord(context);
        if (teleport !== undefined) return teleport;
        if (!unchanged()) return true;
        return await recoverRunOutcome(context);
      } catch (error) {
        if (attempt.claim && !attempt.detached) {
          await attempt.claim.release();
        }
        debugWarn(
          "recovery",
          "Recorded turn recovery failed; retaining local work",
          error,
        );
        return true;
      }
    }
  };
  if (scope) return visit(scope);
  try {
    await visitRecoveryScopes(store.list("scopes"), (target) => {
      const recovery = visit(target);
      return store.journal
        ? recovery.catch((error) =>
            debugWarn(
              "recovery",
              "Retaining unreadable recorded scope",
              target,
              error,
            ),
          )
        : recovery;
    });
  } finally {
    if (recovering.get(listener) === generation) {
      recovering.delete(listener);
      if (pendingRecoveries.delete(listener))
        scheduleRecordedTurnRecovery(
          listener,
          () => recoverRecordedTurns(listener, deps),
          deps.retryDelayMs,
        );
    }
  }
}
