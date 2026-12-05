import { getTeleportStatus } from "@/backend/api/environments";
import { loadDurableQueuedInputEntries } from "@/websocket/listener/input-disposition";
import type { RecordedRecovery } from "@/websocket/listener/recorded-recovery-context";
import {
  hasCompletedTeleportInput,
  prepareRecordedInputTerminal,
} from "@/websocket/listener/recorded-turn-terminal";
import { markRecoveryClaimCompletionPending } from "@/websocket/listener/recovery-claim-completion";
import {
  acquireRecoveryClaim,
  resolveRecoveryEligibility,
} from "@/websocket/listener/recovery-ownership";
import { getConversationRuntimeKey } from "@/websocket/listener/runtime";
import { retireReadyTeleportRecord } from "@/websocket/listener/teleport-ready-cleanup";
import { retireTeleportTerminalProof } from "@/websocket/listener/teleport-terminal-transfer";
export async function recoverTeleportRecord(context: RecordedRecovery) {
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
    retry,
    attempt,
  } = context;
  let deferred = false;
  const teleportId =
    recoveryRecord.teleport?.teleportId ?? recoveryRecord.teleportId;
  if (teleportId) {
    const teleport = await (deps.teleportStatus ?? getTeleportStatus)(
      record.agentId,
      record.conversationId,
      teleportId,
    );
    if (!unchanged()) {
      return true;
    }
    if (teleport.status === "completed") {
      if (runningCompletion?.independentSuccessor && record.revision) {
        markRecoveryClaimCompletionPending(
          store,
          record,
          recoverySnapshot?.revisionToken ?? record.revision,
        );
        return true;
      }
      if (!retireReadyTeleportRecord(store, record)) deferred = true;
    } else if (teleport.status === "failed") {
      const failureWasAdmitted =
        loadDurableQueuedInputEntries(listener, runtime.key).some(
          ({ disposition, payload }) =>
            (disposition === "queued" || disposition === "started") &&
            payload.scope.agentId === record.agentId &&
            payload.scope.conversationId === record.conversationId &&
            payload.identity.domain === "teleport" &&
            payload.identity.id === teleportId,
        ) ||
        hasCompletedTeleportInput(
          listener,
          getConversationRuntimeKey(record.agentId, record.conversationId),
          teleportId,
        );
      if (
        failureWasAdmitted &&
        runningCompletion?.independentSuccessor &&
        record.revision
      ) {
        markRecoveryClaimCompletionPending(
          store,
          record,
          recoverySnapshot?.revisionToken ?? record.revision,
        );
        return true;
      }
      if (!failureWasAdmitted || !recoveryRecord.teleport || !record.revision) {
        deferred = true;
      } else if (recoveryRecord.teleport.readyRevision === record.revision) {
        if (!retireReadyTeleportRecord(store, record)) deferred = true;
      } else {
        try {
          store.write(
            { ...record, teleportId: undefined, teleport: undefined },
            record.revision,
          );
        } catch {
          deferred = true;
        }
      }
    } else if (
      recoveryRecord.teleport &&
      !recoveryRecord.teleport.ready &&
      record.revision
    ) {
      const teleportIntent = recoveryRecord.teleport;
      const intentAuthority = teleportIntent.terminalAuthority;
      if (
        intentAuthority?.recoveryLineageId &&
        (terminalAuthority?.lineageId !== intentAuthority.recoveryLineageId ||
          terminalAuthority.revisionToken !== intentAuthority.authorityRevision)
      ) {
        return true;
      }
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
      if (!attempt.claim?.owned || !unchanged()) {
        await attempt.claim?.release();
        attempt.claim = undefined;
        return true;
      }
      const terminalReady =
        !teleportIntent.activeTurn ||
        prepareRecordedInputTerminal(
          listener,
          terminalStore,
          runtime,
          recoveryRecord,
          recoveryRecord.runId,
          "end_turn",
          terminalAuthority,
        );
      if (!terminalReady || !attempt.claim.owned || !unchanged()) {
        await attempt.claim.release();
        attempt.claim = undefined;
        return true;
      }
      try {
        const committedRevision =
          teleportIntent.committedRevision ??
          teleportIntent.intentRevision ??
          runningCompletion?.effectRevision ??
          record.revision;
        if (runningCompletion?.independentSuccessor) {
          store.writeRecoveryLineageSnapshot({
            agentId: record.agentId,
            conversationId: record.conversationId,
            lineageId: runningCompletion.lineageId,
            update: {
              teleport: {
                ...teleportIntent,
                ready: true,
                committedRevision,
                preserveSuccessorWork: true,
              },
            },
          });
          retireTeleportTerminalProof(recoveryRecord, committedRevision);
        } else {
          const readyRecord = store.write(
            {
              ...record,
              teleport: {
                ...teleportIntent,
                ready: true,
                committedRevision,
                ...(record.revision !== committedRevision
                  ? { preserveSuccessorWork: true }
                  : {}),
              },
            },
            record.revision,
          );
          retireTeleportTerminalProof(readyRecord, committedRevision);
        }
      } catch {
        deferred = true;
      }
      await attempt.claim.release();
      attempt.claim = undefined;
    } else {
      deferred = true;
    }
    return deferred;
  }
  return undefined;
}
