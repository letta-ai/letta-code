import {
  completeRecordedClaim,
  type RecordedRecovery,
  retireRecordedClaim,
} from "@/websocket/listener/recorded-recovery-context";
import { hasRecordedTerminalEvidence } from "@/websocket/listener/recorded-turn-terminal";
import { markRecoveryClaimCompletionPending } from "@/websocket/listener/recovery-claim-completion";
import {
  acquireRecoveryClaim,
  resolveRecoveryEligibility,
} from "@/websocket/listener/recovery-ownership";
export async function recoverPendingCompletion(context: RecordedRecovery) {
  const {
    listener,
    deps,
    runtime,
    store,
    terminalStore,
    record,
    runningCompletion,
    recoverySnapshot,
    unchanged,
    attempt,
  } = context;
  let deferred = false;
  if (record.recoveryClaimCompletion?.state === "pending") {
    const eligibility = await resolveRecoveryEligibility(
      runtime,
      deps.canRecover,
    );
    if (eligibility !== "owned") {
      return true;
    }
    if (!unchanged()) {
      return true;
    }
    attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(runtime);
    if (!attempt.claim) {
      return true;
    }
    if (!unchanged()) {
      await attempt.claim.release();
      return true;
    }
    if (!(await completeRecordedClaim(context, attempt.claim))) {
      attempt.claim.abandon();
      return true;
    }
    const retirement = record.revision
      ? retireRecordedClaim(
          context,
          record.recoveryClaimCompletion.lineageId,
          record.revision,
        )
      : "failed";
    if (retirement === "failed" || retirement === "preserved") {
      deferred = true;
    }
    return deferred;
  }
  if (
    runningCompletion?.state === "running" &&
    runningCompletion.independentSuccessor &&
    runningCompletion.effectRevision &&
    hasRecordedTerminalEvidence(listener, terminalStore, {
      agentId: record.agentId,
      conversationId: record.conversationId,
      runtimeKey: runtime.key,
      identities:
        runningCompletion.effectInputIdentities ??
        record.durableInputIdentities,
      revision: runningCompletion.effectRevision,
      authorityRevision: recoverySnapshot?.revisionToken,
      recoveryLineageId: runningCompletion.lineageId,
    })
  ) {
    const eligibility = await resolveRecoveryEligibility(
      runtime,
      deps.canRecover,
    );
    if (eligibility !== "owned" || !unchanged()) {
      return true;
    }
    attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(runtime);
    if (!attempt.claim?.owned || !unchanged()) {
      await attempt.claim?.release();
      return true;
    }
    const pendingCompletion = markRecoveryClaimCompletionPending(
      store,
      record,
      recoverySnapshot?.revisionToken ?? record.revision,
    );
    if (
      !pendingCompletion?.revision ||
      !attempt.claim.owned ||
      !(await completeRecordedClaim(context, attempt.claim))
    ) {
      attempt.claim.abandon();
      return true;
    }
    const retirement = retireRecordedClaim(
      context,
      runningCompletion.lineageId,
      pendingCompletion.revision,
    );
    if (retirement !== "removed" && retirement !== "stale") {
      deferred = true;
    }
    return deferred;
  }
  return undefined;
}
