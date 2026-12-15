import { randomUUID } from "node:crypto";
import type { ResumeData } from "@/agent/check-approval";
import {
  allRecordedResults,
  type createInterruptedTurnStore,
  type InterruptedTurnRecord,
  recordedToolResults,
} from "./interrupted-turn-record";
import { recoveredApprovalDecisions } from "./recovery-sync";

export function prepareRecordedContinuation(
  store: Pick<ReturnType<typeof createInterruptedTurnStore>, "write">,
  record: InterruptedTurnRecord,
  recoveryRecord: InterruptedTurnRecord,
  owned: ResumeData["pendingApprovals"],
) {
  const runningCompletion = record.recoveryClaimCompletion;
  const decisions = recoveryRecord.unstartedToolCallIds?.length
    ? recoveredApprovalDecisions(recoveryRecord, owned)
    : [];
  const unstarted = new Set(
    decisions.flatMap((decision) =>
      decision.type === "approve" && !decision.precomputedResult
        ? [decision.approval.toolCallId]
        : [],
    ),
  );
  const toolCallIds = owned.map((approval) => approval.toolCallId);
  const approvals = recordedToolResults(
    recoveryRecord,
    toolCallIds.filter((id) => !unstarted.has(id)),
  );
  const continuation = owned.every((approval) =>
    recoveryRecord.toolCallIds.includes(approval.toolCallId),
  )
    ? recoveryRecord
    : {
        ...recoveryRecord,
        toolCallIds,
        results: approvals,
        requestOtid: randomUUID(),
      };
  const recoveryLineageId = runningCompletion?.lineageId ?? randomUUID();
  const persistedContinuation = runningCompletion
    ? {
        ...continuation,
        revision: recoveryRecord.revision,
        recoveryClaimCompletion: record.recoveryClaimCompletion,
      }
    : store.write(
        {
          ...continuation,
          recoveryClaimCompletion: {
            lineageId: recoveryLineageId,
            state: "running",
            effectToolCallIds: continuation.toolCallIds,
            effectRunId: continuation.runId,
            effectRequestOtid: continuation.requestOtid,
            effectWorkingDirectory: continuation.workingDirectory,
            effectActingUserId: continuation.actingUserId ?? null,
            effectResults: allRecordedResults(continuation),
            effectUnstartedToolCallIds: continuation.unstartedToolCallIds ?? [],
            effectInputIdentities: continuation.durableInputIdentities ?? [],
            effectTerminalConsumerIds: continuation.terminalConsumerIds ?? [],
            effectTeleport: continuation.teleport,
          },
        },
        record.revision ?? null,
      );
  return {
    decisions: unstarted.size ? decisions : undefined,
    approvals,
    continuation,
    recoveryLineageId,
    persistedContinuation,
  };
}
