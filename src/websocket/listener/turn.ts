import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { fetchRunErrorInfo } from "@/agent/approval-recovery";
import {
  CHATGPT_PLAN_ROTATION_MAX_SWAPS_PER_TURN,
  formatPlanRotationNotice,
  rotateChatGPTPlanOnQuotaLimit,
} from "@/agent/chatgpt-plan-rotation";
import { getResumeDataFromBackend } from "@/agent/check-approval";
import { retrieveResumeState } from "@/agent/ephemeral-conversation";
import { getStreamToolContextId } from "@/agent/message";
import {
  getRetryDelayMs,
  isApprovalPendingError,
  isEmptyResponseRetryable,
  STALE_APPROVAL_RECOVERY_DENIAL_REASON,
} from "@/agent/turn-recovery-policy";
import { getBackend } from "@/backend";
import {
  createBuffers,
  findLastAssistantText,
  onChunk,
  toLines,
} from "@/cli/helpers/accumulator";
import { saveDeliveredReminders } from "@/reminders/delivered-reminders";
import { telemetry } from "@/telemetry";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import type { StopReasonType } from "@/types/protocol_v2";
import { isCloudApiDeploymentInterrupted } from "@/utils/cloud-api-shutdown";
import { isDebugEnabled } from "@/utils/debug";
import { clearRecoveredApprovalStateUnlessRetained } from "@/websocket/listener/runtime";
import { bindTurnDeliveryOwner } from "./approval-delivery-owner";
import { EMPTY_RESPONSE_MAX_RETRIES } from "./constants";
import { getConversationWorkingDirectory } from "./cwd";
import { bindInlineExternalTools } from "./external-tools";
import { listenerWorkBudget } from "./fifo-time-slice";
import { emitInterruptApprovals, populateInterruptQueue } from "./interrupts";
import { getOrCreateConversationPermissionModeStateRef } from "./permission-mode";
import { emitRetryDelta, emitRuntimeStateUpdates } from "./protocol-outbound";
import {
  emitRecoverableRetryNotice,
  emitRecoverableStatusNotice,
  getConsumerLoopErrorMessage,
  getTranscriptLoopErrorMessage as getSafeTerminalError,
} from "./recoverable-notices";
import {
  finalizeHandledRecoveryTurn,
  shouldAttemptPostStopApprovalRecovery,
} from "./recovery";
import type {
  RecoveryAuthorityStore,
  RecoveryEvidenceWriter,
} from "./recovery-evidence";
import { getRecoveryEligibility } from "./recovery-ownership";
import { normalizeCwdAgentId } from "./scope";
import { markAwaitingAcceptedApprovalContinuationRunId } from "./send";
import { injectQueuedSkillContent } from "./skill-injection";
import { emitStreamRecoveryStatusDeltas } from "./stream-recovery-status";
import * as tp from "./teleport";
import type { ListenerTransport } from "./transport";
import { handleApprovalStop } from "./turn-approval";
import { completeSuccessfulListenerTurn } from "./turn-completion";
import {
  createTurnCorrelation,
  type TurnCorrelation,
} from "./turn-correlation";
import {
  commitFirstSend,
  createQueuedTurnConsumer,
  createTurnDurabilityOwnership,
  type TurnContinuationMetadata,
} from "./turn-durability-ownership";
import { createTurnFinalizer } from "./turn-finalizer";
import {
  rebuildTurnInputWithFreshDenials,
  refreshTurnInputOtidsForNewRequest,
  updateTurnInputMessagesPreservingOtids,
} from "./turn-input-state";
import type { TurnLease } from "./turn-lifecycle";
import { finishTurnIfMaxTurnsReached } from "./turn-max-turns";
import { observeListenerTurn } from "./turn-observers";
import {
  getPostStopErrorDetails,
  sendPostStopRetry,
  shouldRetryPostStopTurn,
  startTurnInput,
} from "./turn-send";
import { prepareListenerTurn } from "./turn-setup";
import { setTurnLoopStatus } from "./turn-status";
import { drainTurnStreamWithEmission } from "./turn-stream";
import { seedInboundUserTranscriptLines } from "./turn-transcript";
import type { ConversationRuntime, IncomingMessage } from "./types";
export async function handleIncomingMessage(
  ...args: Parameters<typeof handleIncomingMessageInner>
): Promise<void> {
  return observeListenerTurn(args[0], args[2].listener, () =>
    handleIncomingMessageInner(...args),
  );
}
async function handleIncomingMessageInner(
  msg: IncomingMessage,
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  onStatusChange?: import("./types").StartListenerOptions["onStatusChange"],
  connectionId?: string,
  dequeuedBatchId: string = `batch-direct-${crypto.randomUUID()}`,
  existingTurnLease?: TurnLease,
  existingTurnCorrelation?: TurnCorrelation,
  terminalCommitGuard?: () => boolean,
  retainRecoveredApprovalState: boolean = false,
  initialInterruptedRevision?: string,
  deferInterruptedCleanup: boolean = false,
  recoveryLineageId?: string,
  recoveryTerminalRevision?: string,
  recoveryAuthorityStore?: RecoveryAuthorityStore,
  recoveryEvidenceWriter?: RecoveryEvidenceWriter,
): Promise<void> {
  const agentId = normalizeCwdAgentId(msg.agentId);
  const requestedConversationId = msg.conversationId || undefined;
  const conversationId = requestedConversationId ?? "default";
  const turnWorkingDirectory = getConversationWorkingDirectory(
    runtime.listener,
    agentId,
    conversationId,
  );
  const turnPermissionModeState = getOrCreateConversationPermissionModeStateRef(
    runtime.listener,
    agentId,
    conversationId,
  );
  let postStopApprovalRecoveryRetries = 0,
    deploymentRecoveryAttempts = 0,
    llmApiErrorRetries = 0,
    emptyResponseRetries = 0,
    chatgptPlanSwaps = 0,
    lastApprovalContinuationAccepted = false,
    continuationSendFailed = false,
    activeDequeuedBatchId = dequeuedBatchId;
  const chatgptExhaustedProviders = new Set<string>();
  const turnCorrelation =
    existingTurnCorrelation ??
    createTurnCorrelation(runtime, msg, activeDequeuedBatchId);
  const msgRunIds: string[] = [];
  let approvalProgress: TurnContinuationMetadata = {
    lastExecutionResults: null,
    lastExecutingToolCallIds: [],
    lastNeedsUserInputToolCallIds: [],
  };
  const durabilityOwnership = createTurnDurabilityOwnership();
  const interruptedRevisionRef = { current: initialInterruptedRevision };
  durabilityOwnership.recordInput(msg);
  const turnLease =
    existingTurnLease ??
    runtime.turnLifecycle.begin({
      origin: "message",
      toolSelection: {
        clientToolAllowlist: msg.clientToolAllowlist,
        clientToolset: msg.clientToolset,
        excludeInteractiveTools: msg.excludeInteractiveTools,
      },
      inlineExternalTools: bindInlineExternalTools(runtime, msg),
      workingDirectory: turnWorkingDirectory,
    });
  const originConnectionCanResume = bindTurnDeliveryOwner(
    runtime,
    connectionId,
  );
  if (!runtime.turnLifecycle.isCurrent(turnLease))
    throw new Error("Cannot continue a turn with a stale lifecycle lease");
  const turnAbortSignal = turnLease.signal;
  const canParkInterrupt = () =>
    runtime.turnLifecycle.isCurrent(turnLease) &&
    (runtime.turnLifecycle.getInterruptionCause(turnLease) !== "transport" ||
      (!interruptedRevisionRef.current &&
        !!approvalProgress.lastExecutionResults?.length));
  const buffers = createBuffers(agentId ?? undefined);
  let cachedTitleAgent: AgentState | null = null;
  const finalizer = createTurnFinalizer({
    runtime,
    turnLease,
    socket,
    ownership: durabilityOwnership,
    turnCorrelation,
    getCachedAgent: () => cachedTitleAgent,
    buffers,
    agentId,
    conversationId,
    terminalCommitGuard,
    interruptedRevisionRef,
    deferInterruptedCleanup,
    recoveryLineageId,
    recoveryTerminalRevision,
    recoveryAuthorityStore,
    mcpOriginatorSuperRunId: msg.mcpOriginatorSuperRunId,
  });
  const {
    finishClaimedTurn,
    finishIfInterrupted,
    finishTurn,
    noteFinalization,
  } = finalizer;
  try {
    const nextSlice = listenerWorkBudget.enter();
    if (nextSlice) {
      await nextSlice;
      if (finishIfInterrupted()) return;
    }
    runtime.lastTerminalLoopErrorMessage = null;
    runtime.lastTerminalLoopErrorRunId = null;
    setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
      agent_id: agentId ?? null,
      conversation_id: conversationId,
    });
    clearRecoveredApprovalStateUnlessRetained(
      runtime,
      retainRecoveredApprovalState,
    );
    emitRuntimeStateUpdates(runtime, {
      agent_id: agentId ?? null,
      conversation_id: conversationId,
    });
    telemetry.setCurrentAgentId(agentId ?? null);
    let turnToolContextId: string | null = null;
    const queuedConsumer = () =>
      createQueuedTurnConsumer({
        parkedInput: msg,
        turnToolContextId,
        runtime,
        ownership: durabilityOwnership,
        interruptedRevisionRef,
        recoveryLineageId,
        recoveryEvidenceWriter,
      });
    const setup = await prepareListenerTurn({
      msg,
      runtime,
      agentId,
      requestedConversationId,
      conversationId,
      workingDirectory: turnWorkingDirectory,
      permissionModeState: turnPermissionModeState,
      turnLease,
      onStatusChange,
      connectionId,
      resolveClientMessageIds: turnCorrelation.resolveClientMessageIds,
    });
    if (setup.kind === "interrupted" || setup.kind === "cancelled") {
      finishTurn({
        stopReason: "cancelled",
        agentId: agentId || null,
        conversationId,
        ...(setup.kind === "interrupted"
          ? { socket }
          : {
              errorNotice: {
                message: setup.reason,
                cancelRequested: turnAbortSignal.aborted,
                abortSignal: turnAbortSignal,
              },
            }),
      });
      return;
    }
    let turnInput = setup.turnInput;
    const inboundUserTranscriptLines = setup.inboundUserTranscriptLines;
    const overrideModel = setup.overrideModel;
    let pendingNormalizationInterruptedToolCallIds =
      setup.pendingNormalizationInterruptedToolCallIds;
    cachedTitleAgent = setup.getCachedAgent();
    const initial = await startTurnInput({
      onPreparationStart: setup.onPreparationStart,
      conversationId,
      agentId,
      socket,
      runtime,
      turnLease,
      workingDirectory: turnWorkingDirectory,
      permissionModeState: turnPermissionModeState,
      preparedToolContext: setup.preparedToolContext.preparedToolContext,
      overrideModel,
      responseFormat: msg.responseFormat,
      getActingUserId: () => durabilityOwnership.actingUserId,
      recoveryLineageId,
      beforeFirstSend: runtime.listener.acceptedInputDispositionLedger?.journal
        ? (messages) =>
            commitFirstSend(
              runtime,
              turnLease,
              messages,
              durabilityOwnership,
              interruptedRevisionRef,
              recoveryLineageId,
              terminalCommitGuard,
            )
        : undefined,
      getInput: () => turnInput,
      getInterruptedToolCallIds: () =>
        pendingNormalizationInterruptedToolCallIds,
      onTerminal: noteFinalization,
      finalizeTerminal: finishTurn,
      getTurnId: () => activeDequeuedBatchId,
      authorityGuard: terminalCommitGuard,
    });
    if (!initial) {
      finishIfInterrupted();
      return;
    }
    const {
      sender: turnInputSender,
      stream: initialStream,
      buildSendOptions,
    } = initial;
    turnInput = initial.input;
    if (!initialStream) {
      return;
    }
    await saveDeliveredReminders(
      runtime.reminderState,
      getBackend(),
      runtime.key,
    );
    let stream = initialStream;
    pendingNormalizationInterruptedToolCallIds = [];
    markAwaitingAcceptedApprovalContinuationRunId(
      runtime,
      turnLease,
      turnInput.messages,
    );
    setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
      agent_id: agentId,
      conversation_id: conversationId,
    });
    turnToolContextId = getStreamToolContextId(
      stream as Stream<LettaStreamingResponse>,
    );
    let runId: string | undefined;
    seedInboundUserTranscriptLines(buffers, inboundUserTranscriptLines);
    while (true) {
      const drained = await drainTurnStreamWithEmission(
        stream as Stream<LettaStreamingResponse>,
        buffers,
        socket,
        runtime,
        {
          agentId,
          conversationId,
          turnLease,
          turnCorrelation,
          msgRunIds,
          runId,
          durableInputIdentities: durabilityOwnership.durableInputIdentities,
          terminalConsumerIds: durabilityOwnership.terminalConsumerIds,
          authorityGuard: terminalCommitGuard,
          interruptedRevisionRef,
          recoveryLineageId,
          recoveryEvidenceWriter,
        },
      );
      const result = drained.result;
      runId = drained.runId;

      const stopReason = result.stopReason;
      const approvals = result.approvals || [];
      const fallbackError = result.fallbackError ?? null;

      emitStreamRecoveryStatusDeltas(socket, runtime, {
        terminalEofGuardFired: result.terminalEofGuardFired,
        stallReconcilerFired: result.stallReconcilerFired,
        runId: runId || runtime.activeRunId,
        agentId,
        conversationId,
      });

      if (finishIfInterrupted(runId || runtime.activeRunId)) {
        break;
      }
      lastApprovalContinuationAccepted = false;
      if (
        finishTurnIfMaxTurnsReached({
          runtime,
          socket,
          buffers,
          stopReason,
          approvals,
          fallbackError,
          runId: runId || runtime.activeRunId,
          agentId,
          conversationId,
          finishTurn,
        })
      ) {
        break;
      }
      if (stopReason === "end_turn") {
        const pendingTeleport = agentId
          ? tp.claimPendingTeleportAtBoundary({
              listener: runtime.listener,
              agentId,
              conversationId,
              activeTurn: true,
            })
          : null;
        if (pendingTeleport) {
          noteFinalization(
            tp.finishClaimedTeleport(
              runtime,
              pendingTeleport,
              finishClaimedTurn,
              {
                canCommit: terminalCommitGuard,
                expectedInterruptedRevision: interruptedRevisionRef.current,
              },
            ),
          );
          return;
        }
        const transcriptLines = toLines(buffers);
        const completion = await completeSuccessfulListenerTurn({
          runtime,
          socket,
          agentId,
          conversationId,
          workingDirectory: turnWorkingDirectory,
          permissionMode: turnPermissionModeState.mode,
          actingUserId: durabilityOwnership.actingUserId,
          assistantMessage: findLastAssistantText(transcriptLines),
          transcriptLines,
          getCachedAgent: setup.getCachedAgent,
          isInterrupted: () =>
            turnAbortSignal.aborted ||
            !runtime.turnLifecycle.isCurrent(turnLease),
        });
        if (
          completion === "interrupted" ||
          finishIfInterrupted(runId || runtime.activeRunId)
        ) {
          break;
        }
        finishTurn({
          stopReason: "end_turn",
          agentId,
          conversationId,
        });
        break;
      }
      if (stopReason === "cancelled") {
        finishTurn({
          stopReason: "cancelled",
          socket,
          runId: runId || runtime.activeRunId,
          agentId: agentId ?? null,
          conversationId,
        });
        break;
      }

      if (stopReason !== "requires_approval") {
        const lastRunId = runId || msgRunIds[msgRunIds.length - 1] || null;
        const runErrorInfo = lastRunId
          ? await fetchRunErrorInfo(lastRunId)
          : null;
        if (finishIfInterrupted(lastRunId || runtime.activeRunId)) {
          break;
        }
        const latestErrorInfo = result.errorInfo;
        const { errorDetail, providerTimeout } = getPostStopErrorDetails(
          latestErrorInfo,
          runErrorInfo,
          fallbackError,
        );
        const quotaError = latestErrorInfo ?? runErrorInfo ?? errorDetail;
        const deploymentInterrupted =
          isCloudApiDeploymentInterrupted(latestErrorInfo) ||
          isCloudApiDeploymentInterrupted(runErrorInfo);
        const shouldRecoverApproval =
          !deploymentInterrupted &&
          shouldAttemptPostStopApprovalRecovery({
            stopReason,
            runIdsSeen: msgRunIds.length,
            retries: postStopApprovalRecoveryRetries,
            runErrorDetail: errorDetail,
            latestErrorText:
              latestErrorInfo?.detail ?? latestErrorInfo?.message ?? null,
            fallbackError,
          });
        const ownsApprovalRecovery =
          shouldRecoverApproval &&
          (await getRecoveryEligibility(runtime)) === "owned";
        if (
          shouldRecoverApproval &&
          finishIfInterrupted(lastRunId || runtime.activeRunId)
        ) {
          break;
        }
        if (ownsApprovalRecovery) {
          postStopApprovalRecoveryRetries += 1;
          emitRecoverableStatusNotice(socket, runtime, {
            kind: "stale_approval_conflict_recovery",
            message:
              "Recovering from stale approval conflict after interrupted/reconnected turn",
            level: "warning",
            runId: lastRunId || undefined,
            agentId,
            conversationId,
          });
          try {
            const agent = await retrieveResumeState(agentId, conversationId);
            const { pendingApprovals: existingApprovals } =
              await getResumeDataFromBackend(agent, requestedConversationId);
            turnInput = rebuildTurnInputWithFreshDenials(
              turnInput,
              existingApprovals ?? [],
              STALE_APPROVAL_RECOVERY_DENIAL_REASON,
              isApprovalPendingError(errorDetail),
            );
          } catch {
            turnInput = rebuildTurnInputWithFreshDenials(
              turnInput,
              [],
              "",
              isApprovalPendingError(errorDetail),
            );
          }
          if (finishIfInterrupted(lastRunId || runtime.activeRunId)) {
            break;
          }
          setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
            agent_id: agentId,
            conversation_id: conversationId,
          });
          const retryInputWithSkillContent = injectQueuedSkillContent(
            turnInput.messages,
            { socket, runtime, agentId, conversationId },
          );
          const retrySendResult = await turnInputSender.send(
            retryInputWithSkillContent,
          );
          turnInput = updateTurnInputMessagesPreservingOtids(
            turnInput,
            retryInputWithSkillContent,
          );
          const retryStream = turnInputSender.accept(retrySendResult);
          if (!retryStream) {
            return;
          }
          stream = retryStream;
          pendingNormalizationInterruptedToolCallIds = [];
          markAwaitingAcceptedApprovalContinuationRunId(
            runtime,
            turnLease,
            turnInput.messages,
          );
          setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
            agent_id: agentId,
            conversation_id: conversationId,
          });
          turnToolContextId = getStreamToolContextId(
            stream as Stream<LettaStreamingResponse>,
          );
          continue;
        }
        if (
          !deploymentInterrupted &&
          isEmptyResponseRetryable(
            stopReason === "llm_api_error" ? "llm_error" : undefined,
            errorDetail,
            emptyResponseRetries,
            EMPTY_RESPONSE_MAX_RETRIES,
          )
        ) {
          emptyResponseRetries += 1;
          const attempt = emptyResponseRetries;
          const delayMs = getRetryDelayMs({
            category: "empty_response",
            attempt,
          });

          if (attempt >= EMPTY_RESPONSE_MAX_RETRIES) {
            turnInput = updateTurnInputMessagesPreservingOtids(turnInput, [
              ...turnInput.messages,
              {
                type: "message" as const,
                role: "user" as const,
                content:
                  "<system-reminder>The previous response was empty. Please provide a response with either text content or a tool call.</system-reminder>",
              },
            ]);
          }

          emitRetryDelta(socket, runtime, {
            message: `Empty LLM response, retrying (attempt ${attempt}/${EMPTY_RESPONSE_MAX_RETRIES})...`,
            reason: "llm_api_error",
            attempt,
            maxAttempts: EMPTY_RESPONSE_MAX_RETRIES,
            delayMs,
            runId: lastRunId || undefined,
            agentId,
            conversationId,
          });

          await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (turnAbortSignal.aborted) {
            throw new Error("Cancelled by user");
          }
          turnInput = refreshTurnInputOtidsForNewRequest(turnInput);
          setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
            agent_id: agentId,
            conversation_id: conversationId,
          });
          const retryInputWithSkillContent = injectQueuedSkillContent(
            turnInput.messages,
            { socket, runtime, agentId, conversationId },
          );
          const retrySendResult = await turnInputSender.send(
            retryInputWithSkillContent,
          );
          turnInput = updateTurnInputMessagesPreservingOtids(
            turnInput,
            retryInputWithSkillContent,
          );
          const retryStream = turnInputSender.accept(retrySendResult);
          if (!retryStream) {
            return;
          }
          stream = retryStream;
          pendingNormalizationInterruptedToolCallIds = [];
          markAwaitingAcceptedApprovalContinuationRunId(
            runtime,
            turnLease,
            turnInput.messages,
          );
          setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
            agent_id: agentId,
            conversation_id: conversationId,
          });
          turnToolContextId = getStreamToolContextId(
            stream as Stream<LettaStreamingResponse>,
          );
          continue;
        }

        if (
          !deploymentInterrupted &&
          agentId &&
          chatgptPlanSwaps < CHATGPT_PLAN_ROTATION_MAX_SWAPS_PER_TURN
        ) {
          const rotation = await rotateChatGPTPlanOnQuotaLimit({
            agentId,
            conversationId,
            currentHandle: null,
            error: quotaError,
            exhaustedProviders: chatgptExhaustedProviders,
            signal: turnAbortSignal,
          });
          if (rotation) {
            chatgptPlanSwaps += 1;
            emitRecoverableRetryNotice(socket, runtime, {
              kind: "transient_provider_retry",
              message: formatPlanRotationNotice(rotation),
              reason: "llm_api_error",
              attempt: chatgptPlanSwaps,
              maxAttempts: CHATGPT_PLAN_ROTATION_MAX_SWAPS_PER_TURN,
              delayMs: 0,
              runId: lastRunId || undefined,
              agentId,
              conversationId,
            });
            if (turnAbortSignal.aborted) {
              throw new Error("Cancelled by user");
            }
            turnInput = refreshTurnInputOtidsForNewRequest(turnInput);
            setTurnLoopStatus(runtime, turnLease, "SENDING_API_REQUEST", {
              agent_id: agentId,
              conversation_id: conversationId,
            });
            const retryInputWithSkillContent = injectQueuedSkillContent(
              turnInput.messages,
              { socket, runtime, agentId, conversationId },
            );
            const retrySendResult = await turnInputSender.send(
              retryInputWithSkillContent,
            );
            turnInput = updateTurnInputMessagesPreservingOtids(
              turnInput,
              retryInputWithSkillContent,
            );
            const retryStream = turnInputSender.accept(retrySendResult);
            if (!retryStream) {
              return;
            }
            stream = retryStream;
            pendingNormalizationInterruptedToolCallIds = [];
            markAwaitingAcceptedApprovalContinuationRunId(
              runtime,
              turnLease,
              turnInput.messages,
            );
            setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
              agent_id: agentId,
              conversation_id: conversationId,
            });
            turnToolContextId = getStreamToolContextId(
              stream as Stream<LettaStreamingResponse>,
            );
            continue;
          }
        }
        const shouldRetry = await shouldRetryPostStopTurn({
          deploymentInterrupted,
          deploymentAttempts: deploymentRecoveryAttempts,
          providerAttempts: llmApiErrorRetries,
          stopReason: (stopReason as StopReasonType) || "error",
          runId: lastRunId,
          errorDetail,
          providerTimeout,
        });
        if (finishIfInterrupted(lastRunId || runtime.activeRunId)) {
          break;
        }
        if (shouldRetry) {
          if (deploymentInterrupted) deploymentRecoveryAttempts += 1;
          else llmApiErrorRetries += 1;
          const retry = await sendPostStopRetry({
            deploymentInterrupted,
            input: turnInput,
            errorDetail,
            attempt: llmApiErrorRetries,
            socket,
            runtime,
            turnLease,
            agentId,
            conversationId,
            runId: lastRunId,
            sender: turnInputSender,
            setInput: (input) => {
              turnInput = input;
            },
            finishIfInterrupted,
            turnCorrelation,
            noCoalesce: msg.noCoalesce,
            recoveryLineageId,
            parkedOriginator: msg.mcpOriginatorSuperRunId ?? null,
            onConsumeQueuedTurn: queuedConsumer().onConsumeQueuedTurn,
            onDequeued: (batchId) => {
              activeDequeuedBatchId = batchId;
            },
          });
          if (retry.kind === "interrupted") break;
          const retryStream = turnInputSender.accept(retry.result);
          if (!retryStream) {
            return;
          }
          stream = retryStream;
          pendingNormalizationInterruptedToolCallIds = [];
          markAwaitingAcceptedApprovalContinuationRunId(
            runtime,
            turnLease,
            turnInput.messages,
          );
          setTurnLoopStatus(runtime, turnLease, "PROCESSING_API_RESPONSE", {
            agent_id: agentId,
            conversation_id: conversationId,
          });
          turnToolContextId = getStreamToolContextId(
            stream as Stream<LettaStreamingResponse>,
          );
          continue;
        }

        const effectiveStopReason: StopReasonType = turnAbortSignal.aborted
          ? "cancelled"
          : (stopReason as StopReasonType) || "error";

        if (effectiveStopReason === "cancelled") {
          finishTurn({
            stopReason: "cancelled",
            socket,
            runId: runId || runtime.activeRunId,
            agentId: agentId ?? null,
            conversationId,
          });
          break;
        }
        const errorMessage =
          errorDetail || `Unexpected stop reason: ${stopReason}`;
        const terminalRunId =
          runId || runtime.activeRunId || runErrorInfo?.run_id;
        const noticeParams = {
          message: errorMessage,
          agentId,
          conversationId,
          errorInfo: latestErrorInfo,
          runErrorInfo: runErrorInfo ?? undefined,
          cancelRequested: turnAbortSignal.aborted,
          abortSignal: turnAbortSignal,
        };
        const terminalError = getConsumerLoopErrorMessage(noticeParams);
        finishTurn({
          stopReason: effectiveStopReason,
          agentId,
          conversationId,
          error: terminalError,
          errorNotice: { ...noticeParams, runId: terminalRunId },
        });
        break;
      }

      const approvalResult = await handleApprovalStop({
        approvals,
        onChunk: (chunk) => onChunk(buffers, chunk),
        runtime,
        socket,
        agentId,
        conversationId,
        turnWorkingDirectory,
        turnPermissionModeState,
        dequeuedBatchId: activeDequeuedBatchId,
        runId,
        msgRunIds,
        turnInput,
        pendingNormalizationInterruptedToolCallIds,
        turnToolContextId,
        turnLease,
        turnCorrelation,
        ...queuedConsumer(),
        processOwnedTurn: msg.processOwnedTurn === true,
        originConnectionId: msg.connectionId,
        originConnectionCanResume,
        authorityGuard: terminalCommitGuard,
        interruptedRevisionRef,
        recoveryLineageId,
        recoveryAuthorityStore,
        buildSendOptions,
        onContinuationSendError: (progress) => {
          continuationSendFailed = true;
          approvalProgress = durabilityOwnership.record(progress);
        },
        dependencies: recoveryEvidenceWriter
          ? { recordListenerWork: recoveryEvidenceWriter }
          : undefined,
      });
      if (approvalResult.kind === "error") {
        const terminalRunId = runId || runtime.activeRunId;
        finishTurn({
          stopReason: "error",
          agentId,
          conversationId,
          error: getSafeTerminalError({ message: approvalResult.message }),
          errorNotice: {
            message: approvalResult.message,
            runId: terminalRunId,
          },
        });
        return;
      }

      turnInput = approvalResult.turnInput;
      activeDequeuedBatchId = approvalResult.dequeuedBatchId;
      pendingNormalizationInterruptedToolCallIds =
        approvalResult.pendingNormalizationInterruptedToolCallIds;
      turnToolContextId = approvalResult.turnToolContextId;
      approvalProgress = durabilityOwnership.record(approvalResult);
      lastApprovalContinuationAccepted =
        approvalResult.lastApprovalContinuationAccepted;

      if (approvalResult.kind === "teleport") {
        const pending = approvalResult.pendingTeleport;
        noteFinalization(
          tp.finishClaimedTeleport(runtime, pending, finishClaimedTurn, {
            canCommit: terminalCommitGuard,
            expectedInterruptedRevision: interruptedRevisionRef.current,
          }),
        );
        return;
      }
      if (approvalResult.kind === "interrupted") {
        if (canParkInterrupt()) {
          populateInterruptQueue(runtime, {
            ...approvalProgress,
            agentId,
            conversationId,
          });
        }
        finishTurn({
          stopReason: "cancelled",
          socket,
          runId: runId || runtime.activeRunId,
          agentId,
          conversationId,
        });
        return;
      }

      if (approvalResult.kind === "terminal") {
        noteFinalization(
          finalizeHandledRecoveryTurn(
            runtime,
            socket,
            {
              drainResult: approvalResult.drainResult,
              agentId,
              conversationId,
              turnId: activeDequeuedBatchId,
            },
            finishTurn,
          ),
        );
        return;
      }

      llmApiErrorRetries = 0;
      stream = approvalResult.stream;
      turnToolContextId = getStreamToolContextId(
        stream as Stream<LettaStreamingResponse>,
      );
    }
  } catch (error) {
    trackBoundaryError({
      errorType: "listener_turn_processing_failed",
      error,
      context: "listener_turn_processing",
      runId: runtime.activeRunId || msgRunIds[msgRunIds.length - 1],
    });
    const canParkUnsentResults =
      canParkInterrupt() && !lastApprovalContinuationAccepted;
    if (
      canParkUnsentResults &&
      (turnAbortSignal.aborted || continuationSendFailed)
    ) {
      populateInterruptQueue(runtime, {
        ...approvalProgress,
        agentId,
        conversationId,
      });
    }
    if (turnAbortSignal.aborted) {
      if (canParkUnsentResults) {
        emitInterruptApprovals(socket, runtime, {
          lastExecutionResults: approvalProgress.lastExecutionResults,
          runId: runtime.activeRunId || msgRunIds[msgRunIds.length - 1],
          agentId,
          conversationId,
        });
      }

      finishTurn({
        stopReason: "cancelled",
        socket,
        runId: runtime.activeRunId || msgRunIds[msgRunIds.length - 1],
        agentId: agentId || null,
        conversationId,
      });
      return;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const terminalRunId = runtime.activeRunId;
    const noticeParams = {
      message: errorMessage,
      agentId,
      conversationId,
      error,
      cancelRequested: turnAbortSignal.aborted,
      abortSignal: turnAbortSignal,
    };
    const terminalError = getConsumerLoopErrorMessage(noticeParams);
    const transition = finishTurn({
      stopReason: "error",
      agentId: agentId || null,
      conversationId,
      error: terminalError,
      errorNotice: { ...noticeParams, runId: terminalRunId },
    });
    if (!transition.finished) {
      return;
    }
    if (isDebugEnabled()) {
      console.error("[Listen] Error handling message:", error);
    }
  } finally {
    await finalizer.close(connectionId, msgRunIds.at(-1));
  }
}
