import type { getResumeDataFromBackend } from "@/agent/check-approval";
import type { getBackend } from "@/backend";
import { debugWarn } from "@/utils/debug";
import {
  getOrCreateProcessTransport,
  getSubscribedListenerConnections,
  inlineToolOwner,
} from "@/websocket/listener/connection";
import { promotePreparedInputTerminals } from "@/websocket/listener/conversation-runtime";
import { setConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { hasPreparedInputTerminalAuthority } from "@/websocket/listener/input-terminal-journal";
import { prepareRecordedContinuation } from "@/websocket/listener/recorded-continuation";
import {
  completeRecordedClaim,
  type RecordedRecovery,
  retireRecordedClaim,
} from "@/websocket/listener/recorded-recovery-context";
import { hasRecordedTerminalEvidence } from "@/websocket/listener/recorded-turn-terminal";
import { markRecoveryClaimCompletionPending } from "@/websocket/listener/recovery-claim-completion";
import {
  createStoreBoundRecoveryEvidenceWriter,
  mergeSettledRecoveryResultRetriably,
} from "@/websocket/listener/recovery-evidence";
import {
  acquireRecoveryClaim,
  resolveRecoveryEligibility,
} from "@/websocket/listener/recovery-ownership";
import { holdJournalExecutor } from "@/websocket/listener/state/journal-executors";
import { handleIncomingMessage } from "@/websocket/listener/turn";
import type { TurnLease } from "@/websocket/listener/turn-lifecycle";
import { bindInlineExternalTools } from "./external-tools";
import { fenceLostRecoveryClaim } from "./recovered-approval-retry";
import { executeRecoveredApprovalContinuation } from "./recovery";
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
  let sideEffectStarted = false;
  attempt.claim = await (deps.acquireClaim ?? acquireRecoveryClaim)(
    runtime,
    () => {
      fenceLostRecoveryClaim(runtime, continuationLease, sideEffectStarted);
      retry();
    },
  );
  if (
    (context.sync || listener.connectionId?.startsWith("conn-")) &&
    !attempt.claim
  ) {
    return true;
  }
  if (attempt.claim?.owned === false || !unchanged()) {
    await attempt.claim?.release();
    return true;
  }
  const sync = context.sync;
  const inlineExternalTools = sync?.externalTools
    ? bindInlineExternalTools(runtime, {
        connectionId: sync.connection.id,
        inlineToolOwner: inlineToolOwner(listener, sync.connection.id),
        externalTools: sync.externalTools,
      })
    : undefined;
  if (sync?.externalTools && !inlineExternalTools?.connectionId) {
    await attempt.claim?.release();
    return true;
  }
  const {
    decisions,
    approvals,
    continuation,
    recoveryLineageId,
    persistedContinuation,
  } = prepareRecordedContinuation(store, record, recoveryRecord, owned);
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
    recoveryOwner: context.recoveryOwner,
    inlineExternalTools,
    workingDirectory: recoveryRecord.workingDirectory,
    initialStatus: decisions ? "EXECUTING_CLIENT_SIDE_TOOL" : undefined,
  });
  const activeContinuationLease = continuationLease;
  const hasRecoveryOwnership = () => !attempt.claim || attempt.claim.owned;
  const recoveryEvidenceWriter = createStoreBoundRecoveryEvidenceWriter(
    store,
    () =>
      runtime.turnLifecycle.isCurrent(activeContinuationLease) &&
      hasRecoveryOwnership(),
  );
  const connection =
    sync?.connection ??
    getSubscribedListenerConnections(listener, {
      agent_id: recoveryRecord.agentId,
      conversation_id: recoveryRecord.conversationId,
    })[0];
  const connectionId = connection?.id;
  const processTurn = deps.processTurn ?? handleIncomingMessage;
  const socket = getOrCreateProcessTransport(listener);
  const revision =
    recoverySnapshot?.revisionToken ?? persistedContinuation.revision;
  const startContinuation = () =>
    decisions
      ? executeRecoveredApprovalContinuation({
          recorded: continuation,
          recoveryClaim: attempt.claim ?? null,
          runtime,
          socket,
          decisions,
          recovered: {
            agentId: recoveryRecord.agentId,
            conversationId: recoveryRecord.conversationId,
            actingUserId: recoveryRecord.actingUserId,
            durableInputIdentities: recoveryRecord.durableInputIdentities,
            terminalConsumerIds: recoveryRecord.terminalConsumerIds,
            interruptedRevision: recoveryRecord.revision,
            recoveryLineageId,
            recoveryRevisionToken: revision,
            recoveryUsesIndependentSuccessor: !!recoverySnapshot,
          },
          recoveryLease: activeContinuationLease,
          workingDirectory: recoveryRecord.workingDirectory,
          turnId: `batch-recovered-startup-${crypto.randomUUID()}`,
          processTurn,
          opts: {
            connectionId,
            dependencies: {
              recordListenerWork: recoveryEvidenceWriter,
              recoveryAuthorityStore: store,
              mergeSettledRecoveryResult: (_, lineageId, result) =>
                mergeSettledRecoveryResultRetriably(store, {
                  agentId: recoveryRecord.agentId,
                  conversationId: recoveryRecord.conversationId,
                  lineageId,
                  result,
                }),
            },
          },
          deliveryOrigin: connection
            ? {
                connectionId: connection.id,
                connectionIdCanResume:
                  connection.options.connectionIdCanResume !== false,
              }
            : null,
          onSideEffectStarted: () => {
            sideEffectStarted = true;
          },
        })
      : processTurn(
          {
            type: "message",
            agentId: recoveryRecord.agentId,
            conversationId: recoveryRecord.conversationId,
            actingUserId: recoveryRecord.actingUserId,
            suppressActingUserFallback:
              recoveryRecord.actingUserId === undefined,
            connectionId,
            processOwnedTurn: !connectionId,
            durableInputIdentities: recoveryRecord.durableInputIdentities,
            terminalConsumerIds: recoveryRecord.terminalConsumerIds,
            messages: [
              { type: "approval", approvals, otid: continuation.requestOtid },
            ],
          },
          socket,
          runtime,
          undefined,
          sync?.connection.id,
          undefined,
          activeContinuationLease,
          undefined,
          hasRecoveryOwnership,
          false,
          revision,
          attempt.claim !== null && attempt.claim !== undefined,
          recoveryLineageId,
          recoveryRecord.revision,
          store,
          recoveryEvidenceWriter,
        );
  const continuationPromise = sync
    ? sync.replayReady.then((replayed) => {
        if (
          replayed &&
          hasRecoveryOwnership() &&
          runtime.turnLifecycle.isCurrent(activeContinuationLease)
        )
          return startContinuation();
        throw new Error("Recorded continuation lost its recovery lease");
      })
    : startContinuation();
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
        attempt.claim?.owned === false ||
        runtime.turnLifecycle.isTransportInterruptedRecovery(
          activeContinuationLease,
        ) ||
        !completed?.revision ||
        completed.recoveryClaimCompletion?.lineageId !== recoveryLineageId
      ) {
        await attempt.claim?.release();
        retry();
        return;
      }
      if (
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
        if (
          completedSnapshot?.revisionToken &&
          hasPreparedInputTerminalAuthority(listener, runtime, {
            interruptedRevision: completed.revision,
            authorityRevision: completedSnapshot.revisionToken,
            recoveryLineageId,
          })
        ) {
          promotePreparedInputTerminals(
            listener,
            terminalStore,
            runtime,
            store,
          );
        }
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
        ? retireRecordedClaim(
            context,
            recoveryLineageId,
            pendingCompletion.revision,
          )
        : "failed";
      if (retirement === "failed" || retirement === "preserved") {
        retry();
      } else if (retirement === "removed") {
        listener.scheduleRestoredQueuePumps?.(runtime.key);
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
        (!attempt.claim || !attempt.claim.owned) &&
        continuationLease &&
        runtime.turnLifecycle.isCurrent(continuationLease)
      ) {
        runtime.turnLifecycle.finish(continuationLease, "cancelled");
      }
    });
  return deferred;
}
