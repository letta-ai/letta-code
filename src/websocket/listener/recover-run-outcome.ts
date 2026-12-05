import { getResumeDataFromBackend } from "@/agent/check-approval";
import { getBackend } from "@/backend";
import type { StopReasonType } from "@/types/protocol_v2";
import {
  completeRecordedClaim,
  type RecordedRecovery,
} from "@/websocket/listener/recorded-recovery-context";
import {
  resolveRecordedRunId,
  retireMissingRun,
} from "@/websocket/listener/recorded-run-resolution";
import { prepareRecordedInputTerminal } from "@/websocket/listener/recorded-turn-terminal";
import { recoverContinuation } from "@/websocket/listener/recover-continuation";
import {
  markRecoveryClaimCompletionPending,
  retireAcknowledgedRecoveryClaim,
} from "@/websocket/listener/recovery-claim-completion";
import {
  acquireRecoveryClaim,
  resolveRecoveryEligibility,
} from "@/websocket/listener/recovery-ownership";
import { turnCommitTicket } from "@/websocket/listener/state/turn-scope";
export async function recoverRunOutcome(context: RecordedRecovery) {
  const {
    listener,
    deps,
    runtime,
    store,
    terminalStore,
    record,
    recoveryRecord,
    runningCompletion,
    recoverySnapshot,
    terminalAuthority,
    unchanged,
    scopeCurrent,
    retry,
    attempt,
  } = context;
  let deferred = false;
  const backend = deps.backend ?? getBackend();
  const agent = await backend.retrieveAgent(record.agentId);
  if (!unchanged()) return true;
  let pending = (
    await (deps.resume ?? getResumeDataFromBackend)(
      agent,
      record.conversationId,
      { includeMessageHistory: false, throwOnReadError: true },
    )
  ).pendingApprovals;
  if (!unchanged()) {
    return true;
  }
  const resolution = await resolveRecordedRunId(
    backend,
    recoveryRecord,
    pending,
    runtime,
  );
  if (resolution.status !== "found") {
    const missing = resolution.status === "not_found" && unchanged();
    const removed = retireMissingRun(store, record, missing);
    if (removed && !record.runId && record.firstSendOtids && store.journal) {
      await store.journal.state.durable(
        turnCommitTicket(store.journal.state, runtime),
      );
      if (!scopeCurrent()) return true;
      const restored = await listener.restoreDurableQueuedInputs?.({
        agentId: record.agentId,
        conversationId: record.conversationId,
      });
      if (restored && scopeCurrent())
        listener.scheduleRestoredQueuePumps?.(runtime.key);
    }
    deferred = !removed || deferred;
    return deferred;
  }
  const recordedRunId = resolution.runId;
  const recordedRun =
    recordedRunId && typeof backend.retrieveRun === "function"
      ? await backend.retrieveRun(recordedRunId)
      : null;
  if (!unchanged()) {
    return true;
  }
  if (
    recordedRun &&
    recordedRun.status !== "running" &&
    recordedRun.status !== "created" &&
    recordedRun.stop_reason !== "requires_approval"
  ) {
    pending = [];
  }
  if (!pending.length) {
    const run = recordedRun;
    if (!unchanged()) {
      return true;
    }
    if (run?.status === "running" || run?.status === "created") {
      return true;
    }
    const recoveredStopReason: StopReasonType =
      run?.status === "failed"
        ? "error"
        : run?.status === "cancelled"
          ? "cancelled"
          : "end_turn";
    if (record.recoveryClaimCompletion?.state === "running") {
      const eligibility = await resolveRecoveryEligibility(
        runtime,
        deps.canRecover,
      );
      if (eligibility !== "owned" || !unchanged()) {
        return true;
      }
      attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(
        runtime,
        () => retry(),
      );
      if (!attempt.claim) {
        return true;
      }
      if (!attempt.claim.owned || !unchanged()) {
        await attempt.claim.release();
        attempt.claim = undefined;
        return true;
      }
      if (
        !prepareRecordedInputTerminal(
          listener,
          terminalStore,
          runtime,
          runningCompletion?.independentSuccessor &&
            runningCompletion.effectRevision
            ? {
                ...recoveryRecord,
                revision: runningCompletion.effectRevision,
              }
            : recoveryRecord,
          recordedRunId,
          recoveredStopReason,
          terminalAuthority,
        )
      ) {
        await attempt.claim.release();
        attempt.claim = undefined;
        return true;
      }
      const pendingCompletion = markRecoveryClaimCompletionPending(
        store,
        record,
        recoverySnapshot?.revisionToken ?? record.revision,
      );
      if (!pendingCompletion?.revision) {
        await attempt.claim.release();
        attempt.claim = undefined;
        return true;
      }
      if (
        !attempt.claim.owned ||
        !(await completeRecordedClaim(context, attempt.claim))
      ) {
        attempt.claim.abandon();
        attempt.claim = undefined;
        return true;
      }
      attempt.claim = undefined;
      const retirement = retireAcknowledgedRecoveryClaim(store, {
        agentId: record.agentId,
        conversationId: record.conversationId,
        lineageId: record.recoveryClaimCompletion.lineageId,
        pendingRevision: pendingCompletion.revision,
      });
      if (retirement === "failed" || retirement === "preserved") {
        deferred = true;
      }
      return deferred;
    }
    const completionEligibility = await resolveRecoveryEligibility(
      runtime,
      deps.canRecover,
    );
    if (completionEligibility !== "owned" || !unchanged()) {
      return true;
    }
    attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(
      runtime,
      () => retry(),
    );
    if (!attempt.claim?.owned || !unchanged()) {
      await attempt.claim?.release();
      attempt.claim = undefined;
      return true;
    }
    if (
      !prepareRecordedInputTerminal(
        listener,
        terminalStore,
        runtime,
        record,
        recordedRunId,
        recoveredStopReason,
        terminalAuthority,
      ) ||
      !attempt.claim.owned ||
      !unchanged()
    ) {
      await attempt.claim.release();
      attempt.claim = undefined;
      return true;
    }
    const removed = store.remove(
      record.agentId,
      record.conversationId,
      record.revision ?? null,
    );
    await attempt.claim.release();
    attempt.claim = undefined;
    return !removed;
  }
  return recoverContinuation(context, backend, pending, recordedRunId);
}
