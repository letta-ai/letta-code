import type { ApprovalDecision } from "@/agent/approval-execution";
import type { recordListenerWork } from "@/websocket/listener/interrupted-turn-record";
import { recordListenerWorkRetriably } from "@/websocket/listener/interrupted-turn-record";
import { createRecoveredApprovalEffectBoundary } from "@/websocket/listener/recovered-approval-checkpoint";
import type { RecoveryEvidenceWriter } from "@/websocket/listener/recovery-evidence";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import { pendingTurnCommit } from "@/websocket/listener/state/turn-scope";
import type { ConversationRuntime } from "@/websocket/listener/types";

export function createTurnCheckpoint(
  runtime: ConversationRuntime,
  revisionRef: { current: string | undefined } | undefined,
  lineage: string | undefined,
  writer?: RecoveryEvidenceWriter,
) {
  let tail = Promise.resolve();
  const state = runtime.listener.acceptedInputDispositionLedger?.journal?.store;
  return (
    update: Parameters<typeof recordListenerWork>[1],
    phase: Parameters<typeof recordListenerWork>[2],
    shouldContinue?: () => boolean,
  ) => {
    const operation = tail.then(async () => {
      using _stage =
        writer && state && update.results
          ? await journalTurns(state).values.stage(update.results)
          : undefined;
      if (shouldContinue?.() === false)
        throw new Error("Turn checkpoint lost its execution lease");
      const revision = await (writer ?? recordListenerWorkRetriably)(
        runtime,
        update,
        phase,
        revisionRef?.current,
        lineage,
        { shouldContinue },
      );
      if (writer && state) {
        const gate = pendingTurnCommit(state, runtime);
        if (gate) await gate;
      }
      if (typeof revision === "string" && revisionRef)
        revisionRef.current = revision;
    });
    tail = state ? operation : operation.catch(() => {});
    return operation;
  };
}

export async function checkpointToolExecution(
  decisions: ApprovalDecision[],
  checkpoint: ReturnType<typeof createTurnCheckpoint>,
  shouldInterrupt: () => boolean,
) {
  const effectBoundary = createRecoveredApprovalEffectBoundary({
    decisions,
    ownsClaim: () => !shouldInterrupt(),
    checkpoint: (results, unstartedToolCallIds, phase) =>
      checkpoint(
        { results, unstartedToolCallIds },
        phase === "before" ? "before_tool_execution" : "after_tool_execution",
        phase === "before" ? () => !shouldInterrupt() : undefined,
      ),
    onCrossed: () => {},
  });
  await checkpoint(
    {
      toolCallIds: decisions.map((decision) => decision.approval.toolCallId),
      results: effectBoundary.initialResults,
      unstartedToolCallIds: effectBoundary.initialUnstartedToolCallIds,
      requestOtid: crypto.randomUUID(),
    },
    "before_tool_execution",
    () => !shouldInterrupt(),
  );
  return effectBoundary;
}
