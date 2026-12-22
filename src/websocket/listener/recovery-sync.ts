import { APIError } from "@letta-ai/letta-client/core/error";
import type { ApprovalDecision } from "@/agent/approval-execution";
import {
  getResumeDataFromBackend,
  type ResumeData,
} from "@/agent/check-approval";
import {
  STALE_APPROVAL_RECOVERY_DENIAL_REASON,
  STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
} from "@/agent/turn-recovery-policy";
import { getBackend } from "@/backend";
import { TRUST_REQUIRES_APPROVAL } from "@/permissions/workspace-trust";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import { readInterruptedTurn } from "./interrupted-turn-read";
import {
  allRecordedResults,
  createInterruptedTurnStore,
} from "./interrupted-turn-record";
import { getRecoveryEligibility } from "./recovery-ownership";
import {
  clearRecoveredApprovalState,
  hasInterruptedCacheForScope,
} from "./runtime";
import type { ConversationRuntime } from "./types";

function isBackendNotFoundError(error: unknown): boolean {
  return (
    (error instanceof APIError &&
      (error.status === 404 || error.status === 422)) ||
    (error instanceof Error && error.name === "LocalBackendNotFoundError")
  );
}

export async function recoverApprovalStateForSync(
  runtime: ConversationRuntime,
  scope: { agent_id: string | null; conversation_id: string },
  deps: Partial<{
    getBackend: typeof getBackend;
    getResumeDataFromBackend: typeof getResumeDataFromBackend;
    readInterruptedTurn: typeof readInterruptedTurn;
  }> = {},
  opts: {
    resumeInterruptedTurn?: boolean;
  } = {},
): Promise<"deferred" | undefined> {
  const resolvedDeps = {
    getBackend,
    getResumeDataFromBackend,
    readInterruptedTurn,
    ...deps,
  };
  if (!scope.agent_id) {
    clearRecoveredApprovalState(runtime);
    return;
  }
  const clearObserverCache = () => {
    if (!opts.resumeInterruptedTurn) return;
    runtime.pendingInterruptedResults = null;
    runtime.pendingInterruptedContext = null;
    runtime.pendingInterruptedToolCallIds = null;
  };
  if (
    hasInterruptedCacheForScope(runtime.listener, scope) &&
    !opts.resumeInterruptedTurn
  ) {
    clearRecoveredApprovalState(runtime);
    return;
  }

  const sameActiveScope =
    runtime.agentId === scope.agent_id &&
    runtime.conversationId === scope.conversation_id;

  if (sameActiveScope && runtime.turnLifecycle.kind !== "idle") {
    clearRecoveredApprovalState(runtime);
    return;
  }

  if (runtime.pendingApprovalResolvers.size > 0 && sameActiveScope) {
    clearRecoveredApprovalState(runtime);
    return;
  }

  const initialEligibility = await getRecoveryEligibility(runtime);
  if (initialEligibility !== "owned") {
    if (initialEligibility === "conflict") clearRecoveredApprovalState(runtime);
    return "deferred";
  }

  const backend = resolvedDeps.getBackend();
  let agent: Awaited<ReturnType<typeof backend.retrieveAgent>>;
  try {
    agent = await backend.retrieveAgent(scope.agent_id);
  } catch (error) {
    if (isBackendNotFoundError(error)) {
      clearObserverCache();
      clearRecoveredApprovalState(runtime);
      return;
    }
    throw error;
  }

  let resumeData: ResumeData;
  try {
    resumeData = await resolvedDeps.getResumeDataFromBackend(
      agent,
      scope.conversation_id,
      {
        includeMessageHistory: false,
        throwOnReadError: true,
      },
    );
  } catch (error) {
    if (isBackendNotFoundError(error)) {
      clearObserverCache();
      clearRecoveredApprovalState(runtime);
      return;
    }
    throw error;
  }

  let pendingApprovals = resumeData.pendingApprovals ?? [];
  if (pendingApprovals.length === 0) {
    clearObserverCache();
    clearRecoveredApprovalState(runtime);
    return;
  }

  const readable = prepareScopeRead(runtime.listener, runtime, true);
  if (readable) await readable;
  if ((await getRecoveryEligibility(runtime)) !== "owned") return "deferred";
  if (
    (hasInterruptedCacheForScope(runtime.listener, scope) &&
      !opts.resumeInterruptedTurn) ||
    (sameActiveScope &&
      (runtime.turnLifecycle.kind !== "idle" ||
        runtime.pendingApprovalResolvers.size > 0))
  ) {
    return;
  }

  const rawRecorded = resolvedDeps.readInterruptedTurn(runtime);
  const recoverySnapshot =
    rawRecorded?.recoveryClaimCompletion?.independentSuccessor &&
    deps.readInterruptedTurn === undefined
      ? createInterruptedTurnStore().readRecoverySnapshot(
          rawRecorded.agentId,
          rawRecorded.conversationId,
          rawRecorded.recoveryClaimCompletion.lineageId,
        )
      : null;
  const recorded = recoverySnapshot?.record ?? rawRecorded;
  if (
    recorded?.recoveryClaimCompletion?.independentSuccessor &&
    pendingApprovals.some(
      (approval) => !recorded.toolCallIds.includes(approval.toolCallId),
    )
  ) {
    pendingApprovals = pendingApprovals.filter((approval) =>
      recorded.toolCallIds.includes(approval.toolCallId),
    );
    if (pendingApprovals.length === 0) return "deferred";
  }
  const staleDenialDecisions = recoveredApprovalDecisions(
    recorded,
    pendingApprovals,
  );

  if (!opts.resumeInterruptedTurn) {
    if (staleDenialDecisions.some((decision) => decision.type === "approve")) {
      clearRecoveredApprovalState(runtime);
      return "deferred";
    }
    runtime.pendingInterruptedResults = staleDenialDecisions
      .filter((decision) => decision.type === "deny")
      .map(({ approval, reason }) => ({
        type: "approval",
        tool_call_id: approval.toolCallId,
        approve: false,
        reason,
      }));
    runtime.pendingInterruptedContext = {
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      continuationEpoch: runtime.continuationEpoch,
    };
    runtime.pendingInterruptedToolCallIds = null;
    clearRecoveredApprovalState(runtime);
    return;
  }

  runtime.recoveredApprovalState = {
    agentId: scope.agent_id,
    conversationId: scope.conversation_id,
    actingUserId: recorded?.actingUserId,
    autoDecisions: staleDenialDecisions,
    allApprovals: pendingApprovals,
    durableInputIdentities: recorded?.durableInputIdentities,
    terminalConsumerIds: recorded?.terminalConsumerIds,
    interruptedRevision: recorded?.revision,
    recoveryLineageId: recorded?.recoveryClaimCompletion?.lineageId,
    recoveryRevisionToken: recoverySnapshot?.revisionToken,
    recoveryUsesIndependentSuccessor:
      recorded?.recoveryClaimCompletion?.independentSuccessor === true,
  };
  clearObserverCache();
  return undefined;
}

export function recoveredApprovalDecisions(
  recorded: ReturnType<typeof readInterruptedTurn>,
  pendingApprovals: ResumeData["pendingApprovals"],
): ApprovalDecision[] {
  const recordedResults = new Map(
    (recorded ? allRecordedResults(recorded) : []).map((result) => [
      result.tool_call_id,
      result,
    ]),
  );
  return pendingApprovals.map((approval) => {
    const saved = recordedResults.get(approval.toolCallId);
    if (recorded?.toolCallIds.includes(approval.toolCallId)) {
      if (
        !saved &&
        recorded.unstartedToolCallIds?.includes(approval.toolCallId)
      ) {
        if (approval.toolName === "TrustWorkspace")
          return {
            type: "deny" as const,
            approval,
            reason: TRUST_REQUIRES_APPROVAL,
          };
        return { type: "approve" as const, approval };
      }
      if (!saved) {
        return {
          type: "deny" as const,
          approval,
          reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
        };
      }
      if (!("tool_return" in saved)) {
        return {
          type: "deny" as const,
          approval,
          reason: saved.reason ?? STALE_APPROVAL_RECOVERY_DENIAL_REASON,
        };
      }
      return {
        type: "approve" as const,
        approval,
        precomputedResult: {
          toolReturn: saved.tool_return,
          status: saved.status,
          stdout: saved.stdout ?? undefined,
          stderr: saved.stderr ?? undefined,
        },
      };
    }
    return {
      type: "deny" as const,
      approval,
      reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
    };
  });
}
