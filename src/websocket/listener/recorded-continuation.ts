import { randomUUID } from "node:crypto";
import {
  allRecordedResults,
  type createInterruptedTurnStore,
  type InterruptedTurnRecord,
  recordedToolResults,
} from "./interrupted-turn-record";

export function prepareRecordedContinuation(
  store: Pick<ReturnType<typeof createInterruptedTurnStore>, "write">,
  record: InterruptedTurnRecord,
  recoveryRecord: InterruptedTurnRecord,
  owned: readonly { toolCallId: string }[],
) {
  const runningCompletion = record.recoveryClaimCompletion;
  const approvals = recordedToolResults(
    recoveryRecord,
    owned.map((approval) => approval.toolCallId),
  );
  const continuation = owned.every((approval) =>
    recoveryRecord.toolCallIds.includes(approval.toolCallId),
  )
    ? recoveryRecord
    : {
        ...recoveryRecord,
        toolCallIds: owned.map((approval) => approval.toolCallId),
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
            effectRoutingContexts: continuation.routingContexts,
            effectTerminalConsumerIds: continuation.terminalConsumerIds ?? [],
            effectTeleport: continuation.teleport,
          },
        },
        record.revision ?? null,
      );
  return { approvals, continuation, recoveryLineageId, persistedContinuation };
}
