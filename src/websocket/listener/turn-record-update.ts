import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import { allRecordedResults } from "@/websocket/listener/recorded-tool-results";

export function inheritRecoveryCompletion(
  previous: InterruptedTurnRecord | null,
  update: Partial<InterruptedTurnRecord>,
  sameRecoveryLineage: boolean,
): InterruptedTurnRecord["recoveryClaimCompletion"] {
  return previous?.recoveryClaimCompletion
    ? sameRecoveryLineage
      ? {
          ...previous.recoveryClaimCompletion,
          effectToolCallIds: update.toolCallIds
            ? [
                ...new Set([
                  ...(previous.recoveryClaimCompletion.effectToolCallIds ??
                    previous.toolCallIds),
                  ...update.toolCallIds,
                ]),
              ]
            : previous.recoveryClaimCompletion.effectToolCallIds,
          effectRunId:
            update.runId !== undefined
              ? update.runId
              : previous.recoveryClaimCompletion.effectRunId,
          effectMcpOriginatorIds:
            update.mcpOriginatorIds ??
            previous.recoveryClaimCompletion.effectMcpOriginatorIds,
          effectPendingSend: Object.hasOwn(update, "pendingSend")
            ? update.pendingSend
            : previous.recoveryClaimCompletion.effectPendingSend,
          effectRequestOtid:
            update.requestOtid ??
            previous.recoveryClaimCompletion.effectRequestOtid,
          effectResults:
            update.results ?? previous.recoveryClaimCompletion.effectResults,
          effectUnstartedToolCallIds: Object.hasOwn(
            update,
            "unstartedToolCallIds",
          )
            ? update.unstartedToolCallIds
            : previous.recoveryClaimCompletion.effectUnstartedToolCallIds,
          effectInputIdentities:
            update.durableInputIdentities ??
            previous.recoveryClaimCompletion.effectInputIdentities,
          effectActingUserId: Object.hasOwn(update, "actingUserId")
            ? (update.actingUserId ?? null)
            : previous.recoveryClaimCompletion.effectActingUserId,
          effectRoutingContexts: Object.hasOwn(update, "routingContexts")
            ? update.routingContexts
            : previous.recoveryClaimCompletion.effectRoutingContexts,
          effectTerminalConsumerIds:
            update.terminalConsumerIds ??
            previous.recoveryClaimCompletion.effectTerminalConsumerIds,
          effectTeleport: Object.hasOwn(update, "teleport")
            ? update.teleport
            : previous.recoveryClaimCompletion.effectTeleport,
        }
      : {
          ...previous.recoveryClaimCompletion,
          independentSuccessor: true,
          effectRevision:
            previous.recoveryClaimCompletion.effectRevision ??
            previous.revision,
          effectInputIdentities:
            previous.recoveryClaimCompletion.effectInputIdentities ??
            previous.durableInputIdentities ??
            [],
          effectToolCallIds:
            previous.recoveryClaimCompletion.effectToolCallIds ??
            previous.toolCallIds,
          effectRunId:
            previous.recoveryClaimCompletion.effectRunId !== undefined
              ? previous.recoveryClaimCompletion.effectRunId
              : previous.runId,
          effectMcpOriginatorIds:
            previous.recoveryClaimCompletion.effectMcpOriginatorIds ??
            previous.mcpOriginatorIds,
          effectPendingSend:
            previous.recoveryClaimCompletion.effectPendingSend ??
            previous.pendingSend,
          effectRequestOtid:
            previous.recoveryClaimCompletion.effectRequestOtid ??
            previous.requestOtid,
          effectWorkingDirectory:
            previous.recoveryClaimCompletion.effectWorkingDirectory ??
            previous.workingDirectory,
          effectActingUserId:
            previous.recoveryClaimCompletion.effectActingUserId !== undefined
              ? previous.recoveryClaimCompletion.effectActingUserId
              : (previous.actingUserId ?? null),
          effectResults:
            previous.recoveryClaimCompletion.effectResults ??
            allRecordedResults(previous),
          effectUnstartedToolCallIds:
            previous.recoveryClaimCompletion.effectUnstartedToolCallIds ??
            previous.unstartedToolCallIds ??
            [],
          effectRoutingContexts:
            previous.recoveryClaimCompletion.effectRoutingContexts ??
            previous.routingContexts,
          effectTerminalConsumerIds:
            previous.recoveryClaimCompletion.effectTerminalConsumerIds ??
            previous.terminalConsumerIds ??
            [],
          effectTeleport:
            previous.recoveryClaimCompletion.effectTeleport ??
            previous.teleport,
        }
    : undefined;
}
