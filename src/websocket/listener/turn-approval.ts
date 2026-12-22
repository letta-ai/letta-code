import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import {
  type ApprovalDecision,
  type ApprovalResult,
  executeApprovalBatch,
} from "@/agent/approval-execution";
import { computeDiffPreviews } from "@/helpers/diff-preview";
import { formatPermissionDenial } from "@/permissions/format-denial";
import { runWithRuntimeContext } from "@/runtime-context";
import type { PermissionModeState } from "@/tools/permission-mode-state";
import type { RequestScriptApproval } from "@/tools/script-approval";
import type { ApprovalClassificationEndMessage } from "@/types/approval-classification-protocol";
import type {
  ApprovalResponseBody,
  ApprovalResponseDecision,
  ControlRequest,
} from "@/types/protocol_v2";
import { debugLog } from "@/utils/debug";
import { mergeImageFailureModesByMessageOtid } from "@/utils/message-image-normalization";
import { recoveredApprovalFailureResults } from "@/websocket/listener/recovered-approval-checkpoint";
import { gateTurnDispatch } from "@/websocket/listener/state/pending-turn-send";
import {
  checkpointToolExecution,
  createTurnCheckpoint,
} from "@/websocket/listener/turn-checkpoint";
import {
  clearPendingApprovalBatchIds,
  collectApprovalResultToolCallIds,
  collectDecisionToolCallIds,
  rememberPendingApprovalBatchIds,
  requestApprovalOverWS,
  validateApprovalResultIds,
} from "./approval";
import { createApprovalDeliveryOwner } from "./approval-delivery-owner";
import {
  applySuggestedPermissionsForApproval,
  buildApprovalSuggestionPayload,
  classifyApprovalsWithSuggestions,
} from "./approval-suggestions";
import {
  type WaitForApprovalTransportOpen,
  waitForApprovalTransportOpen,
} from "./approval-transport-wait";
import { TO_SUBSCRIBERS } from "./connection";
import { appendQueuedTurnToInput } from "./continuation-input";
import { isRemoteExternalTool } from "./external-tools";
import { readInterruptedTurn } from "./interrupted-turn-read";
import {
  createToolExecutionOutputEmitter,
  emitInterruptToolReturnMessage,
  emitToolExecutionAbortedEvents,
  emitToolExecutionFinishedEvents,
  emitToolExecutionStartedEvents,
  normalizeExecutionResultsForInterruptParity,
} from "./interrupts";
import {
  createLifecycleMessageBase,
  emitCanonicalMessageDelta,
  emitDequeuedUserMessage,
  emitProtocolV2Message,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import { consumeQueuedTurn, prepareCommittedQueuedTurn } from "./queue";
import { debugLogApprovalResumeState } from "./recovery";
import type {
  RecoveryAuthorityStore,
  RecoveryEvidenceWriter,
} from "./recovery-evidence";
import { ensureSecretsHydratedForAgent } from "./secrets-sync";
import {
  type ApprovalContinuationSendResult,
  markAwaitingAcceptedApprovalContinuationRunId,
  sendApprovalContinuationWithRetry,
  sendMessageStreamWithRetry,
} from "./send";
import { injectQueuedSkillContent } from "./skill-injection";
import { claimPendingTeleportAtBoundary } from "./teleport";
import type { ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import {
  createTurnInputState,
  ensureTurnInputMessageOtids,
  type TurnInputState,
  updateTurnInputMessagesPreservingOtids,
} from "./turn-input-state";
import type { TurnLease } from "./turn-lifecycle";
import { setTurnLoopStatus } from "./turn-status";
import type {
  ConversationRuntime,
  IncomingMessage,
  PendingTeleport,
} from "./types";

type ApprovalBranchProgress = {
  turnInput: TurnInputState;
  dequeuedBatchId: string;
  pendingNormalizationInterruptedToolCallIds: string[];
  turnToolContextId: string | null;
  lastExecutionResults: ApprovalResult[] | null;
  lastExecutingToolCallIds: string[];
  lastNeedsUserInputToolCallIds: string[];
  lastApprovalContinuationAccepted: boolean;
};
export type ApprovalBranchResult =
  | ({
      kind: "continue";
      stream: Stream<LettaStreamingResponse>;
    } & ApprovalBranchProgress)
  | ({ kind: "interrupted" } & ApprovalBranchProgress)
  | ({
      kind: "teleport";
      pendingTeleport: PendingTeleport;
    } & ApprovalBranchProgress)
  | ({
      kind: "terminal";
      drainResult: Extract<
        ApprovalContinuationSendResult,
        { kind: "terminal" }
      >["drainResult"];
    } & ApprovalBranchProgress)
  | { kind: "error"; message: string };
export async function handleApprovalStop(params: {
  approvals: Array<{
    toolCallId: string;
    toolName: string;
    toolArgs: string;
  }>;
  onChunk?: Parameters<typeof executeApprovalBatch>[1];
  runtime: ConversationRuntime;
  socket: ListenerTransport;
  agentId?: string | null;
  conversationId: string;
  turnWorkingDirectory: string;
  turnPermissionModeState: PermissionModeState;
  dequeuedBatchId: string;
  runId?: string;
  msgRunIds: string[];
  turnInput: TurnInputState;
  pendingNormalizationInterruptedToolCallIds: string[];
  turnToolContextId: string | null;
  turnLease: TurnLease;
  turnCorrelation?: TurnCorrelation;
  allowQueuedContinuation?: boolean;
  parkedOriginator?: string | null;
  onConsumeQueuedTurn?: (queuedTurn: IncomingMessage) => void | Promise<void>;
  processOwnedTurn?: boolean;
  originConnectionId?: string;
  originConnectionCanResume?: boolean;
  authorityGuard?: () => boolean;
  interruptedRevisionRef?: { current: string | undefined };
  recoveryLineageId?: string;
  recoveryAuthorityStore?: RecoveryAuthorityStore;
  buildSendOptions: () => Parameters<
    typeof sendApprovalContinuationWithRetry
  >[2];
  onContinuationSendError?: (progress: ApprovalBranchProgress) => void;
  dependencies?: {
    classifyApprovals?: typeof classifyApprovalsWithSuggestions;
    executeApprovalBatch?: typeof executeApprovalBatch;
    ensureSecretsHydrated?: typeof ensureSecretsHydratedForAgent;
    sendApprovalContinuation?: typeof sendApprovalContinuationWithRetry;
    waitForApprovalTransportOpen?: WaitForApprovalTransportOpen;
    recordListenerWork?: RecoveryEvidenceWriter;
  };
}): Promise<ApprovalBranchResult> {
  const {
    approvals,
    runtime,
    socket,
    agentId,
    conversationId,
    turnWorkingDirectory,
    turnPermissionModeState,
    dequeuedBatchId,
    runId,
    msgRunIds,
    turnInput,
    turnToolContextId,
    turnLease,
    turnCorrelation,
    processOwnedTurn = false,
    originConnectionId,
    originConnectionCanResume = true,
    authorityGuard = () => true,
    interruptedRevisionRef,
    recoveryLineageId,
    buildSendOptions,
    dependencies,
  } = params;
  const abortSignal = turnLease.signal;
  const classifyApprovals =
    dependencies?.classifyApprovals ?? classifyApprovalsWithSuggestions;
  const executeApprovals =
    dependencies?.executeApprovalBatch ?? executeApprovalBatch;
  const ensureSecretsHydrated =
    dependencies?.ensureSecretsHydrated ?? ensureSecretsHydratedForAgent;
  const sendApprovalContinuation =
    dependencies?.sendApprovalContinuation ?? sendApprovalContinuationWithRetry;
  const waitForTransportOpen =
    dependencies?.waitForApprovalTransportOpen ?? waitForApprovalTransportOpen;
  const checkpoint = createTurnCheckpoint(
    runtime,
    interruptedRevisionRef,
    recoveryLineageId,
    dependencies?.recordListenerWork,
  );
  if (approvals.length === 0) {
    return {
      kind: "error",
      message: "requires_approval stop returned no approvals",
    };
  }
  clearPendingApprovalBatchIds(runtime, approvals);
  rememberPendingApprovalBatchIds(runtime, approvals, dequeuedBatchId);
  const classificationRunId =
    runId || runtime.activeRunId || msgRunIds[msgRunIds.length - 1];
  const shouldInterrupt = () =>
    abortSignal.aborted ||
    !runtime.turnLifecycle.isCurrent(turnLease) ||
    !authorityGuard();
  if (shouldInterrupt()) {
    return {
      kind: "interrupted",
      turnInput,
      dequeuedBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults: null,
      lastExecutingToolCallIds: [],
      lastNeedsUserInputToolCallIds: [],
      lastApprovalContinuationAccepted: false,
    };
  }
  const classificationScope = {
    agent_id: agentId,
    conversation_id: conversationId,
  };
  const classificationPermissionMode = turnPermissionModeState.mode;
  const classificationPermissionModeState = {
    mode: classificationPermissionMode,
  };
  const { autoAllowed, autoDenied, needsUserInput } = await classifyApprovals(
    approvals,
    {
      treatAskAsDeny: false,
      requireArgsForAutoApprove: true,
      missingNameReason: "Tool call incomplete - missing name",
      workingDirectory: turnWorkingDirectory,
      permissionModeState: classificationPermissionModeState,
      agentId: agentId ?? undefined,
      toolContextId: turnToolContextId ?? undefined,
    },
  );
  if (shouldInterrupt()) {
    return {
      kind: "interrupted",
      turnInput,
      dequeuedBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults: null,
      lastExecutingToolCallIds: [],
      lastNeedsUserInputToolCallIds: [],
      lastApprovalContinuationAccepted: false,
    };
  }
  const classificationEnd: ApprovalClassificationEndMessage = {
    ...createLifecycleMessageBase(
      "approval_classification_end",
      classificationRunId,
    ),
    auto_allowed_tool_call_ids: autoAllowed.map(
      (entry) => entry.approval.toolCallId,
    ),
    auto_denied_tool_call_ids: autoDenied.map(
      (entry) => entry.approval.toolCallId,
    ),
    user_input_tool_call_ids: needsUserInput.map(
      (entry) => entry.approval.toolCallId,
    ),
    permission_mode: classificationPermissionMode,
  };
  emitCanonicalMessageDelta(
    socket,
    runtime,
    classificationEnd,
    classificationScope,
  );
  const continuationWasFullyAutoHandled = needsUserInput.length === 0;
  let pendingNeedsUserInput = [...needsUserInput];
  let lastNeedsUserInputToolCallIds = pendingNeedsUserInput.map(
    (ac) => ac.approval.toolCallId,
  );
  let lastExecutionResults: ApprovalResult[] | null = null;
  let lastExecutingToolCallIds: string[] = [];
  const { isDeliveryReady, awaitTerminalDeliveries } =
    createApprovalDeliveryOwner(
      runtime,
      socket,
      shouldInterrupt,
      originConnectionId,
      originConnectionCanResume,
    );
  const waitForDelivery = async () => {
    const result = await waitForTransportOpen(isDeliveryReady, shouldInterrupt);
    if (result === "interrupted" && recoveryLineageId) {
      runtime.turnLifecycle.markTransportInterruption(turnLease);
    }
    return result;
  };
  const interruptTermination = (
    interruptedTurnInput: TurnInputState = turnInput,
    interruptedBatchId: string = dequeuedBatchId,
  ): ApprovalBranchProgress & { kind: "interrupted" } => {
    return {
      kind: "interrupted",
      turnInput: interruptedTurnInput,
      dequeuedBatchId: interruptedBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults,
      lastExecutingToolCallIds,
      lastNeedsUserInputToolCallIds,
      lastApprovalContinuationAccepted: false,
    };
  };
  const decisions: ApprovalDecision[] = [
    ...autoAllowed.map((ac) => ({
      type: "approve" as const,
      approval: ac.approval,
    })),
    ...autoDenied.map((ac) => ({
      type: "deny" as const,
      approval: ac.approval,
      reason: formatPermissionDenial(ac.permission, ac.denyReason),
    })),
  ];
  if (shouldInterrupt()) {
    return interruptTermination();
  }
  if (pendingNeedsUserInput.length > 0) {
    if (shouldInterrupt()) {
      return interruptTermination();
    }
    while (pendingNeedsUserInput.length > 0) {
      const ac = pendingNeedsUserInput.shift();
      if (!ac) {
        break;
      }

      if (shouldInterrupt()) {
        return interruptTermination();
      }

      const requestId = ac.context?.workspaceTrust
        ? `trust-${crypto.randomUUID()}`
        : `perm-${ac.approval.toolCallId}`;
      const diffs = await computeDiffPreviews(
        ac.approval.toolName,
        ac.parsedArgs,
        turnWorkingDirectory,
      );
      if (shouldInterrupt()) {
        return interruptTermination();
      }
      const controlRequest: ControlRequest = {
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "can_use_tool",
          tool_name: ac.approval.toolName,
          input: ac.context?.workspaceTrust
            ? { description: ac.context.workspaceTrust }
            : ac.parsedArgs,
          tool_call_id: ac.approval.toolCallId,
          ...buildApprovalSuggestionPayload(ac.context),
          blocked_path: null,
          ...(diffs.length > 0 ? { diffs } : {}),
        },
        agent_id: agentId ?? undefined,
        conversation_id: conversationId,
      };

      let responseBody: ApprovalResponseBody;
      try {
        responseBody = await requestApprovalOverWS(
          runtime,
          socket,
          turnLease,
          requestId,
          controlRequest,
        );
      } catch (error) {
        if (shouldInterrupt()) {
          return interruptTermination();
        }
        throw error;
      }

      if (shouldInterrupt()) {
        return interruptTermination();
      }

      if ("decision" in responseBody) {
        const response = responseBody.decision as ApprovalResponseDecision;
        if (response.behavior === "allow") {
          if (shouldInterrupt()) return interruptTermination();
          const savedSuggestions = await applySuggestedPermissionsForApproval({
            decision: response,
            context: ac.context,
            workingDirectory: turnWorkingDirectory,
          });
          if (shouldInterrupt()) return interruptTermination();
          const finalApproval =
            !ac.context?.workspaceTrust && response.updated_input
              ? {
                  ...ac.approval,
                  toolArgs: JSON.stringify(response.updated_input),
                }
              : ac.approval;
          decisions.push({
            type: "approve",
            approval: finalApproval,
            approvedWorkspace: ac.context?.workspaceTrust,
            reason: response.message,
          });

          if (savedSuggestions && pendingNeedsUserInput.length > 0) {
            const reclassified = await classifyApprovalsWithSuggestions(
              pendingNeedsUserInput.map((entry) => entry.approval),
              {
                treatAskAsDeny: false,
                requireArgsForAutoApprove: true,
                missingNameReason: "Tool call incomplete - missing name",
                workingDirectory: turnWorkingDirectory,
                permissionModeState: classificationPermissionModeState,
                agentId: agentId ?? undefined,
                toolContextId: turnToolContextId ?? undefined,
              },
            );
            if (shouldInterrupt()) return interruptTermination();

            decisions.push(
              ...reclassified.autoAllowed.map((entry) => ({
                type: "approve" as const,
                approval: entry.approval,
              })),
              ...reclassified.autoDenied.map((entry) => ({
                type: "deny" as const,
                approval: entry.approval,
                reason: formatPermissionDenial(
                  entry.permission,
                  entry.denyReason,
                ),
              })),
            );
            pendingNeedsUserInput = [...reclassified.needsUserInput];
            lastNeedsUserInputToolCallIds = pendingNeedsUserInput.map(
              (entry) => entry.approval.toolCallId,
            );
          }
        } else {
          decisions.push({
            type: "deny",
            approval: ac.approval,
            reason: response?.message || "Denied via WebSocket",
          });
        }
      } else {
        decisions.push({
          type: "deny",
          approval: ac.approval,
          reason: responseBody.error,
        });
      }
    }
  }

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  const approvedDecisions = decisions.filter((item) => item.type === "approve");
  const executionRunId =
    runId || runtime.activeRunId || msgRunIds[msgRunIds.length - 1];
  if (approvedDecisions.length > 0 && !processOwnedTurn && !isDeliveryReady()) {
    if ((await waitForDelivery()) === "interrupted") {
      return interruptTermination();
    }
  }

  if (shouldInterrupt()) {
    return interruptTermination();
  }
  const effectBoundary = await checkpointToolExecution(
    decisions,
    checkpoint,
    shouldInterrupt,
  );
  if (shouldInterrupt()) return interruptTermination();
  const emitToolExecutionOutput = createToolExecutionOutputEmitter(
    socket,
    runtime,
    {
      runId: executionRunId,
      agentId,
      conversationId,
      shouldEmit: () =>
        runtime.turnLifecycle.isCurrent(turnLease) && authorityGuard(),
    },
  );

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  const onFileWrite = (filePath: string, content: string) => {
    if (!runtime.turnLifecycle.isCurrent(turnLease) || !authorityGuard())
      return;
    emitProtocolV2Message(
      socket,
      runtime,
      {
        type: "file_ops",
        path: filePath,
        cg_entries: [],
        ops: [],
        source: "agent",
        document_content: content,
      } as never,
      {
        agent_id: agentId,
        conversation_id: conversationId,
      },
      TO_SUBSCRIBERS,
    );
  };

  let executionResults: Awaited<ReturnType<typeof executeApprovalBatch>>;
  try {
    if (
      agentId &&
      approvedDecisions.some(
        ({ approval }) =>
          !isRemoteExternalTool(approval.toolName, turnToolContextId),
      )
    ) {
      await ensureSecretsHydrated(runtime.listener, agentId);
    }
    if (shouldInterrupt()) {
      return interruptTermination();
    }
    lastExecutingToolCallIds = approvedDecisions.map(
      (decision) => decision.approval.toolCallId,
    );
    runtime.turnLifecycle.setExecutingToolCallIds(
      turnLease,
      lastExecutingToolCallIds,
    );
    setTurnLoopStatus(runtime, turnLease, "EXECUTING_CLIENT_SIDE_TOOL", {
      agent_id: agentId,
      conversation_id: conversationId,
    });
    emitRuntimeStateUpdates(runtime, {
      agent_id: agentId,
      conversation_id: conversationId,
    });
    emitToolExecutionStartedEvents(socket, runtime, {
      toolCalls: approvedDecisions.map((decision) => ({
        toolCallId: decision.approval.toolCallId,
        toolName: decision.approval.toolName,
        toolArgs: decision.approval.toolArgs,
      })),
      runId: executionRunId,
      agentId,
      conversationId,
    });
    const batch = new AbortController();
    const requestScriptApproval: RequestScriptApproval = async ({
      toolName,
      toolCallId,
      input,
      signal,
    }) => {
      const nestedSignal = signal
        ? AbortSignal.any([signal, batch.signal])
        : batch.signal;
      nestedSignal.throwIfAborted();
      const requestId = `perm-${toolCallId}`;
      const diffs = await computeDiffPreviews(
        toolName,
        input,
        turnWorkingDirectory,
      );
      const response = await requestApprovalOverWS(
        runtime,
        socket,
        turnLease,
        requestId,
        {
          type: "control_request",
          request_id: requestId,
          agent_id: agentId ?? undefined,
          conversation_id: conversationId,
          request: {
            subtype: "can_use_tool",
            tool_name: toolName,
            tool_call_id: toolCallId,
            input,
            permission_suggestions: [],
            blocked_path: null,
            ...(diffs.length ? { diffs } : {}),
          },
        },
        nestedSignal,
      );
      if (shouldInterrupt() || nestedSignal.aborted)
        throw new Error("Approval cancelled.");
      if ("error" in response)
        return { decision: "deny", reason: response.error };
      const decision = response.decision;
      return decision.behavior === "allow"
        ? { decision: "allow", updatedInput: decision.updated_input }
        : { decision: "deny", reason: decision.message };
    };
    executionResults = await runWithRuntimeContext(
      { requestScriptApproval },
      () =>
        executeApprovals(decisions, params.onChunk, {
          toolContextId: turnToolContextId ?? undefined,
          abortSignal,
          onStreamingOutput: emitToolExecutionOutput,
          workingDirectory: turnWorkingDirectory,
          parentScope:
            agentId && conversationId ? { agentId, conversationId } : undefined,
          onFileWrite,
          beforeToolExecution: effectBoundary.beforeToolExecution,
          afterToolExecution: effectBoundary.afterToolExecution,
        }),
    ).finally(() => batch.abort());
  } catch (error) {
    const boundaryResults = effectBoundary.results;
    const failureResults = [
      ...boundaryResults,
      ...recoveredApprovalFailureResults(decisions, error).filter(
        (result) =>
          !boundaryResults.some(
            (saved) => saved.tool_call_id === result.tool_call_id,
          ),
      ),
    ];
    lastExecutionResults = failureResults;
    await checkpoint(
      {
        results: failureResults,
        unstartedToolCallIds: effectBoundary.unstartedToolCallIds,
      },
      "after_tool_execution",
    );

    emitToolExecutionOutput.flush();
    if (!shouldInterrupt() && !processOwnedTurn && !isDeliveryReady()) {
      if ((await waitForDelivery()) === "interrupted") throw error;
    }
    if (!shouldInterrupt()) {
      const abortedDeliveries = emitToolExecutionAbortedEvents(
        socket,
        runtime,
        {
          toolCallIds: lastExecutingToolCallIds,
          runId: executionRunId,
          agentId,
          conversationId,
        },
      );
      if (!processOwnedTurn) {
        const result = await awaitTerminalDeliveries(abortedDeliveries);
        if (result === "interrupted" && recoveryLineageId) {
          runtime.turnLifecycle.markTransportInterruption(turnLease);
        }
      }
    }
    throw error;
  } finally {
    emitToolExecutionOutput.flush();
  }
  if (!runtime.turnLifecycle.isCurrent(turnLease)) {
    return interruptTermination();
  }
  const persistedExecutionResults = normalizeExecutionResultsForInterruptParity(
    runtime,
    turnLease,
    executionResults,
    lastExecutingToolCallIds,
  );
  validateApprovalResultIds(
    decisions.map((decision) => ({
      approval: {
        toolCallId: decision.approval.toolCallId,
      },
    })),
    persistedExecutionResults,
  );
  lastExecutionResults = persistedExecutionResults;
  await checkpoint(
    { results: persistedExecutionResults, unstartedToolCallIds: [] },
    "after_tool_execution",
  );
  if (shouldInterrupt()) return interruptTermination();

  if (!processOwnedTurn && !isDeliveryReady()) {
    if ((await waitForDelivery()) === "interrupted") {
      return interruptTermination();
    }
  }
  const terminalDeliveries = emitToolExecutionFinishedEvents(socket, runtime, {
    approvals: persistedExecutionResults,
    runId: executionRunId,
    agentId,
    conversationId,
  });
  terminalDeliveries.push(
    ...emitInterruptToolReturnMessage(
      socket,
      runtime,
      persistedExecutionResults,
      executionRunId,
      "tool-return",
    ),
  );

  if (
    !processOwnedTurn &&
    (await awaitTerminalDeliveries(terminalDeliveries)) === "interrupted"
  ) {
    runtime.turnLifecycle.markTransportInterruption(turnLease);
    return interruptTermination();
  }

  if (shouldInterrupt()) {
    return interruptTermination();
  }

  const pendingTeleport = agentId
    ? claimPendingTeleportAtBoundary({
        listener: runtime.listener,
        agentId,
        conversationId,
        activeTurn: true,
        continuation: { approvals: persistedExecutionResults },
      })
    : null;
  if (pendingTeleport) {
    clearPendingApprovalBatchIds(
      runtime,
      decisions.map((decision) => decision.approval),
    );
    return {
      kind: "teleport",
      pendingTeleport,
      turnInput,
      dequeuedBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults,
      lastExecutingToolCallIds,
      lastNeedsUserInputToolCallIds,
      lastApprovalContinuationAccepted: false,
    };
  }

  const interruptedRecord =
    recoveryLineageId && params.recoveryAuthorityStore
      ? params.recoveryAuthorityStore.readRecoverySnapshot(
          runtime.agentId ?? "",
          runtime.conversationId,
          recoveryLineageId,
        )?.record
      : readInterruptedTurn(runtime);
  let nextTurnInput = createTurnInputState([
    {
      type: "approval",
      approvals: persistedExecutionResults,
      otid: interruptedRecord?.requestOtid ?? crypto.randomUUID(),
    },
  ]);
  let continuationBatchId = dequeuedBatchId;
  const sendOptions = buildSendOptions() ?? {};
  if (shouldInterrupt()) return interruptTermination();
  const consumedQueuedTurn =
    params.allowQueuedContinuation === false
      ? null
      : runtime.listener.acceptedInputDispositionLedger?.journal
        ? (
            await prepareCommittedQueuedTurn(runtime, {
              recoveryLineageId,
              parkedOriginator: params.parkedOriginator,
            })
          )(!shouldInterrupt())
        : consumeQueuedTurn(runtime);
  if (consumedQueuedTurn) {
    const { dequeuedBatch, queuedTurn } = consumedQueuedTurn;
    await params.onConsumeQueuedTurn?.(queuedTurn);
    sendOptions.actingUserId = queuedTurn.actingUserId ?? null;
    turnCorrelation?.appendDequeuedBatch(dequeuedBatch.batchId);
    continuationBatchId = dequeuedBatch.batchId;
    nextTurnInput = appendQueuedTurnToInput(nextTurnInput, queuedTurn);
    emitDequeuedUserMessage(socket, runtime, queuedTurn, dequeuedBatch);
  }

  const nextInputWithSkillContent = injectQueuedSkillContent(
    nextTurnInput.messages,
    { socket, runtime, agentId, conversationId },
  );
  nextTurnInput = updateTurnInputMessagesPreservingOtids(
    nextTurnInput,
    nextInputWithSkillContent,
  );

  if (shouldInterrupt()) {
    return interruptTermination(nextTurnInput, continuationBatchId);
  }

  setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  debugLog(
    "Listen",
    "approval_continuation_send conversation_id=%s",
    conversationId,
  );
  let sendResult: ApprovalContinuationSendResult;
  try {
    const imageFailureModesByMessageOtid = mergeImageFailureModesByMessageOtid(
      sendOptions.imageFailureModesByMessageOtid,
      nextTurnInput.imageFailureModesByMessageOtid,
    );
    const gateSend = (messages: TurnInputState["messages"]) =>
      gateTurnDispatch(
        runtime,
        turnLease,
        messages[0]?.otid,
        recoveryLineageId,
        authorityGuard,
      );
    const options = {
      ...sendOptions,
      ...(imageFailureModesByMessageOtid
        ? { imageFailureModesByMessageOtid }
        : {}),
    };
    const gate = gateSend(nextInputWithSkillContent);
    if (gate) await gate;
    sendResult = await sendApprovalContinuation(
      conversationId,
      nextInputWithSkillContent,
      {
        ...options,
        ...(continuationWasFullyAutoHandled
          ? { allowResponseStateReuse: true }
          : {}),
      },
      socket,
      runtime,
      turnLease,
      { authorityGuard },
    );
    if (
      sendResult.kind === "terminal" &&
      consumedQueuedTurn &&
      runtime.listener.acceptedInputDispositionLedger?.journal
    ) {
      const steering = ensureTurnInputMessageOtids(
        nextInputWithSkillContent.filter((message) => "content" in message),
      );
      if (steering.length) {
        nextTurnInput = updateTurnInputMessagesPreservingOtids(
          nextTurnInput,
          steering,
        );
        const dispatch = gateSend(steering);
        if (dispatch) await dispatch;
        sendResult = {
          kind: "stream",
          stream: await sendMessageStreamWithRetry(
            conversationId,
            steering,
            options,
            socket,
            runtime,
            turnLease,
            { authorityGuard },
          ),
        };
      }
    }
  } catch (error) {
    if (shouldInterrupt()) {
      return interruptTermination(nextTurnInput, continuationBatchId);
    }
    params.onContinuationSendError?.(interruptTermination());
    throw error;
  }
  if (sendResult.kind === "terminal") {
    return {
      kind: "terminal",
      drainResult: sendResult.drainResult,
      turnInput: nextTurnInput,
      dequeuedBatchId: continuationBatchId,
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId,
      lastExecutionResults,
      lastExecutingToolCallIds,
      lastNeedsUserInputToolCallIds,
      lastApprovalContinuationAccepted: false,
    };
  }
  const stream = sendResult.stream;

  clearPendingApprovalBatchIds(
    runtime,
    decisions.map((decision) => decision.approval),
  );
  if (agentId) {
    await debugLogApprovalResumeState(runtime, {
      agentId,
      conversationId,
      expectedToolCallIds: collectDecisionToolCallIds(
        decisions.map((decision) => ({
          approval: {
            toolCallId: decision.approval.toolCallId,
          },
        })),
      ),
      sentToolCallIds: collectApprovalResultToolCallIds(
        persistedExecutionResults,
      ),
    });
  }
  markAwaitingAcceptedApprovalContinuationRunId(
    runtime,
    turnLease,
    nextTurnInput.messages,
  );
  setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  runtime.turnLifecycle.setExecutingToolCallIds(turnLease, []);
  emitRuntimeStateUpdates(runtime, {
    agent_id: agentId,
    conversation_id: conversationId,
  });

  return {
    kind: "continue",
    stream,
    turnInput: nextTurnInput,
    dequeuedBatchId: continuationBatchId,
    pendingNormalizationInterruptedToolCallIds: [],
    turnToolContextId: null,
    lastExecutionResults,
    lastExecutingToolCallIds,
    lastNeedsUserInputToolCallIds,
    lastApprovalContinuationAccepted: nextTurnInput.messages.some(
      (message) => "approvals" in message,
    ),
  };
}
