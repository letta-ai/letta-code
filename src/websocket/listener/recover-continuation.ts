import type { getResumeDataFromBackend } from "@/agent/check-approval";
import type { getBackend } from "@/backend";
import { debugWarn } from "@/utils/debug";
import {
  getOrCreateProcessTransport,
  getSubscribedListenerConnections,
} from "@/websocket/listener/connection";
import { setConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { prepareRecordedContinuation } from "@/websocket/listener/recorded-continuation";
import {
  completeRecordedClaim,
  type RecordedRecovery,
} from "@/websocket/listener/recorded-recovery-context";
import { hasRecordedTerminalEvidence } from "@/websocket/listener/recorded-turn-terminal";
import {
  markRecoveryClaimCompletionPending,
  retireAcknowledgedRecoveryClaim,
} from "@/websocket/listener/recovery-claim-completion";
import { createStoreBoundRecoveryEvidenceWriter } from "@/websocket/listener/recovery-evidence";
import {
  acquireRecoveryClaim,
  resolveRecoveryEligibility,
} from "@/websocket/listener/recovery-ownership";
import { holdJournalExecutor } from "@/websocket/listener/state/journal-executors";
import { handleIncomingMessage } from "@/websocket/listener/turn";
import type { TurnLease } from "@/websocket/listener/turn-lifecycle";
export async function recoverContinuation(
  context: RecordedRecovery,
  backend: ReturnType<typeof getBackend>,
  pending: Awaited<
    ReturnType<typeof getResumeDataFromBackend>
  >["pendingApprovals"],
  recordedRunId: string,
) {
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
    unchanged,
    retry,
    attempt,
  } = context;
  let deferred = false;
  let continuationLease: TurnLease | undefined;
  const owned = [];
  for (const approval of pending) {
    if (recoveryRecord.toolCallIds.includes(approval.toolCallId)) {
      owned.push(approval);
      continue;
    }
    if (!approval.messageId || !recordedRunId) continue;
    const messages = await backend.retrieveMessage(approval.messageId);
    if (
      messages.some(
        (message) => "run_id" in message && message.run_id === recordedRunId,
      )
    )
      owned.push(approval);
  }
  if (!unchanged()) {
    return true;
  }
  if (!owned.length) {
    if (runningCompletion) {
      return true;
    }
    if (
      !store.remove(
        record.agentId,
        record.conversationId,
        record.revision ?? null,
      )
    ) {
      deferred = true;
    }
    return deferred;
  }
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
  attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(
    runtime,
    () => {
      retry();
    },
  );
  if (listener.connectionId?.startsWith("conn-") && !attempt.claim) {
    return true;
  }
  if (!unchanged()) {
    await attempt.claim?.release();
    attempt.claim = undefined;
    return true;
  }
  const hasProvablyUnstartedApproval = owned.some((approval) =>
    recoveryRecord.unstartedToolCallIds?.includes(approval.toolCallId),
  );
  if (hasProvablyUnstartedApproval) {
    await attempt.claim?.release();
    attempt.claim = undefined;
    return true;
  }
  const { approvals, continuation, recoveryLineageId, persistedContinuation } =
    prepareRecordedContinuation(store, record, recoveryRecord, owned);
  runtime.pendingInterruptedResults = null;
  runtime.pendingInterruptedContext = null;
  runtime.pendingInterruptedToolCallIds = null;
  (deps.setCwd ?? setConversationWorkingDirectory)(
    listener,
    recoveryRecord.agentId,
    recoveryRecord.conversationId,
    recoveryRecord.workingDirectory,
  );
  continuationLease = runtime.turnLifecycle.begin({
    origin: "approval_recovery",
    workingDirectory: recoveryRecord.workingDirectory,
  });
  const activeContinuationLease = continuationLease;
  const hasRecoveryOwnership = () => !attempt.claim || attempt.claim.owned;
  const recoveryEvidenceWriter = createStoreBoundRecoveryEvidenceWriter(
    store,
    () =>
      runtime.turnLifecycle.isCurrent(activeContinuationLease) &&
      hasRecoveryOwnership(),
  );
  const connectionId = getSubscribedListenerConnections(listener, {
    agent_id: recoveryRecord.agentId,
    conversation_id: recoveryRecord.conversationId,
  })[0]?.id;
  const continuationPromise = (deps.processTurn ?? handleIncomingMessage)(
    {
      type: "message",
      agentId: recoveryRecord.agentId,
      conversationId: recoveryRecord.conversationId,
      actingUserId: recoveryRecord.actingUserId,
      suppressActingUserFallback: recoveryRecord.actingUserId === undefined,
      connectionId,
      processOwnedTurn: !connectionId,
      durableInputIdentities: recoveryRecord.durableInputIdentities,
      terminalConsumerIds: recoveryRecord.terminalConsumerIds,
      messages: [
        { type: "approval", approvals, otid: continuation.requestOtid },
      ],
    },
    getOrCreateProcessTransport(listener),
    runtime,
    undefined,
    undefined,
    undefined,
    continuationLease,
    undefined,
    hasRecoveryOwnership,
    false,
    recoverySnapshot?.revisionToken ?? persistedContinuation.revision,
    attempt.claim !== null && attempt.claim !== undefined,
    recoveryLineageId,
    recoveryRecord.revision,
    store,
    recoveryEvidenceWriter,
  );
  attempt.detached = true;
  const releaseContinuation = holdJournalExecutor(listener);
  void continuationPromise
    .then(async () => {
      const completedSnapshot = store.readRecoverySnapshot(
        continuation.agentId,
        continuation.conversationId,
        recoveryLineageId,
      );
      const completed = completedSnapshot?.record;
      if (
        runtime.turnLifecycle.isTransportInterruptedRecovery(
          activeContinuationLease,
        ) ||
        !completed?.revision ||
        completed.recoveryClaimCompletion?.lineageId !== recoveryLineageId ||
        !hasRecordedTerminalEvidence(listener, terminalStore, {
          agentId: continuation.agentId,
          conversationId: continuation.conversationId,
          runtimeKey: runtime.key,
          identities: completed.durableInputIdentities,
          revision: completed.revision,
          authorityRevision: completedSnapshot?.revisionToken,
          recoveryLineageId,
        })
      ) {
        await attempt.claim?.release();
        retry();
        return;
      }
      const pendingCompletion = markRecoveryClaimCompletionPending(
        store,
        completed,
        completedSnapshot?.revisionToken,
      );
      if (!pendingCompletion) {
        await attempt.claim?.release();
        retry();
        return;
      }
      if (
        attempt.claim &&
        !(await completeRecordedClaim(context, attempt.claim))
      ) {
        attempt.claim.abandon();
        retry();
        return;
      }
      const retirement = pendingCompletion.revision
        ? retireAcknowledgedRecoveryClaim(store, {
            agentId: continuation.agentId,
            conversationId: continuation.conversationId,
            lineageId: recoveryLineageId,
            pendingRevision: pendingCompletion.revision,
          })
        : "failed";
      if (retirement === "failed" || retirement === "preserved") {
        retry();
      }
    })
    .catch(async (error) => {
      if (
        continuationLease &&
        runtime.turnLifecycle.isCurrent(continuationLease)
      ) {
        runtime.turnLifecycle.requestCancellation({ cause: "transport" });
        runtime.turnLifecycle.finish(continuationLease, "cancelled");
      }
      await attempt.claim?.release();
      debugWarn(
        "recovery",
        "Recorded continuation failed; retaining local work",
        error,
      );
      retry();
    })
    .finally(() => {
      releaseContinuation?.();
      if (
        attempt.claim &&
        !attempt.claim.owned &&
        continuationLease &&
        runtime.turnLifecycle.isCurrent(continuationLease)
      ) {
        runtime.turnLifecycle.finish(continuationLease, "cancelled");
      }
    });
  return deferred;
}
