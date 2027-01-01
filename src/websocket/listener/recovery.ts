import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import {
  type ApprovalDecision,
  executeApprovalBatch,
} from "@/agent/approval-execution";
import { normalizeStreamErrorTypeToStopReason } from "@/agent/turn-recovery-policy";
import { createBuffers } from "@/cli/helpers/accumulator";
import { drainStreamWithResume } from "@/cli/helpers/stream";
import { prepareToolExecutionContextForScope } from "@/tools/toolset";
import type { InlineExternalTools, StreamDelta } from "@/types/protocol_v2";
import { debugWarn } from "@/utils/debug";
import { runJournalExecutor } from "@/websocket/listener/state/journal-executors";
import {
  publishChannelRuntimeToolsForTurn,
  releaseChannelRuntimeToolsForTurn,
} from "./channel-runtime-tools";
import { normalizeCloudRetryWireMessage } from "./cloud-retry-message";
import {
  findListenerConnectionByTransport,
  getSubscribedListenerConnections,
  resolveTurnExecutionConnectionId,
} from "./connection";
import { LISTENER_STREAM_RESUME_POLICY } from "./constants";
import { promotePreparedInputTerminals } from "./conversation-runtime";
import { getConversationWorkingDirectory } from "./cwd";
import {
  bindInlineExternalTools,
  captureNotificationWait,
  isRemoteExternalTool,
  resolveRuntimeToolContextOptions,
} from "./external-tools";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import {
  createToolExecutionOutputEmitter,
  emitInterruptToolReturnMessage,
  emitToolExecutionAbortedEvents,
  emitToolExecutionFinishedEvents,
  emitToolExecutionStartedEvents,
  normalizeToolReturnWireMessage,
  populateInterruptQueue,
} from "./interrupts";
import {
  createListenerAgentModContext,
  createListenerModEvents,
  ensureListenerModAdaptersForAgent,
} from "./mod-adapter";
import { awaitOrderedOutboundDeliveries } from "./outbound-delivery";
import { getOutboundQueueStats, OUTBOUND_QUEUE_LIMITS } from "./outbound-wire";
import { getOrCreateConversationPermissionModeStateRef } from "./permission-mode";
import {
  emitCanonicalMessageDelta,
  emitLoopStatusUpdate,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import {
  emitLoopErrorNotice,
  getTranscriptLoopErrorMessage,
} from "./recoverable-notices";
import {
  createRecoveredApprovalEffectBoundary,
  recoveredApprovalFailureResults,
} from "./recovered-approval-checkpoint";

export {
  getApprovalToolCallDesyncErrorText,
  isApprovalToolCallDesyncError,
  isRetriablePostStopError,
  shouldAttemptPostStopApprovalRecovery,
} from "./recovery-error-policy";

import { scheduleQueuePump } from "./queue";
import {
  fenceLostRecoveryClaim,
  scheduleRecoveredApprovalRetry,
} from "./recovered-approval-retry";
import {
  createRecoveredTurnFinalizer,
  finalizeHandledRecoveryTurn,
} from "./recovered-turn-finalizer";
import {
  markRecoveryClaimCompletionPending,
  retireAcknowledgedRecoveryClaim,
} from "./recovery-claim-completion";
import {
  createRecoveryEvidenceCheckpoint,
  type RecoveredContinuationProcessTurn,
  type RecoveryAuthorityStore,
  type RecoveryEvidenceWriter,
  type SettledRecoveryResultWriter,
} from "./recovery-evidence";
import {
  acquireRecoveryClaim,
  type canRecoverConversation,
  type RecoveryAuthority,
  resolveRecoveryEligibility,
  type syncRecoveryAuthority,
} from "./recovery-ownership";
import {
  clearRecoveredApprovalState,
  hasInterruptedCacheForScope,
} from "./runtime";
import { ensureSecretsHydratedForAgent } from "./secrets-sync";
import {
  getListenerTransportKind,
  isListenerTransportOpen,
  type ListenerTransport,
} from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import { replayPendingTurnFinishedToConnection } from "./turn-finished-replay";
import { createTurnInputState } from "./turn-input-state";
import type { TurnLease } from "./turn-lifecycle";
import { setTurnLoopStatus } from "./turn-status";

export { finalizeHandledRecoveryTurn };

import type { ConversationRuntime, StartListenerOptions } from "./types";
export async function drainRecoveryStreamWithEmission(
  recoveryStream: Stream<LettaStreamingResponse>,
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  params: {
    agentId?: string | null;
    conversationId: string;
    turnLease: TurnLease;
    turnCorrelation?: TurnCorrelation;
    authorityGuard?: () => boolean;
  },
): Promise<Awaited<ReturnType<typeof drainStreamWithResume>>> {
  let recoveryRunIdSent = false;

  return drainStreamWithResume(
    recoveryStream,
    createBuffers(params.agentId || ""),
    () => {},
    params.turnLease.signal,
    undefined,
    ({ chunk, shouldOutput, errorInfo }) => {
      if (
        !runtime.turnLifecycle.isCurrent(params.turnLease) ||
        params.authorityGuard?.() === false
      ) {
        return undefined;
      }
      const maybeRunId = (chunk as { run_id?: unknown }).run_id;
      if (typeof maybeRunId === "string") {
        runtime.turnLifecycle.setRunId(params.turnLease, maybeRunId);
        params.turnCorrelation?.observeRun(maybeRunId);
        if (!recoveryRunIdSent) {
          recoveryRunIdSent = true;
          emitLoopStatusUpdate(socket, runtime, {
            agent_id: params.agentId ?? undefined,
            conversation_id: params.conversationId,
          });
        }
      }

      if (errorInfo) {
        emitLoopErrorNotice(socket, runtime, {
          message: errorInfo.message || "Stream error",
          stopReason: normalizeStreamErrorTypeToStopReason(
            errorInfo.error_type,
          ),
          isTerminal: false,
          runId: runtime.activeRunId || errorInfo.run_id,
          agentId: params.agentId ?? undefined,
          conversationId: params.conversationId,
          errorInfo,
          abortSignal: params.turnLease.signal,
        });
      }

      if (shouldOutput) {
        const normalizedChunk =
          normalizeCloudRetryWireMessage(chunk) ??
          normalizeToolReturnWireMessage(
            chunk as unknown as Record<string, unknown>,
          );
        if (normalizedChunk) {
          emitCanonicalMessageDelta(
            socket,
            runtime,
            {
              ...normalizedChunk,
              type: "message",
            } as StreamDelta,
            {
              agent_id: params.agentId ?? undefined,
              conversation_id: params.conversationId,
            },
          );
        }
      }

      return undefined;
    },
    undefined,
    undefined,
    LISTENER_STREAM_RESUME_POLICY,
  );
}

export type RecoveredContinuationDependencies = {
  ensureSecretsHydrated?: typeof ensureSecretsHydratedForAgent;
  ensureModAdapters?: typeof ensureListenerModAdaptersForAgent;
  prepareToolExecutionContext?: typeof prepareToolExecutionContextForScope;
  executeApprovalBatch?: typeof executeApprovalBatch;
  executeTool?: NonNullable<
    Parameters<typeof executeApprovalBatch>[2]
  >["executeTool"];
  recordListenerWork?: RecoveryEvidenceWriter;
  mergeSettledRecoveryResult?: SettledRecoveryResultWriter;
  recoveryAuthorityStore?: RecoveryAuthorityStore;
  acquireRecoveryClaim?: typeof acquireRecoveryClaim;
  canRecover?: typeof canRecoverConversation;
};
type RecoveryDeliveryOrigin = {
  connectionId: string;
  connectionIdCanResume: boolean;
};
type RecoveredContinuationOptions = {
  onStatusChange?: StartListenerOptions["onStatusChange"];
  connectionId?: string;
  externalTools?: InlineExternalTools;
  inlineToolOwner?: string;
  dependencies?: RecoveredContinuationDependencies;
  syncAuthority?: ReturnType<typeof syncRecoveryAuthority>;
  onLeaseAcquired?: () => Promise<void>;
};
export function startRecoveredApprovalContinuation(
  ...args: Parameters<typeof runRecoveredApprovalContinuation>
): Promise<boolean> {
  return runJournalExecutor(args[0].listener, () =>
    runRecoveredApprovalContinuation(...args),
  );
}
async function runRecoveredApprovalContinuation(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  processTurn: RecoveredContinuationProcessTurn,
  opts?: RecoveredContinuationOptions,
): Promise<boolean> {
  const recovered = runtime.recoveredApprovalState;
  const canStart = () =>
    runtime.turnLifecycle.kind === "idle" &&
    runtime.recoveredApprovalState === recovered;
  if (!recovered?.autoDecisions?.length || !canStart()) return false;
  const originConnection = opts?.connectionId
    ? (runtime.listener.connections.get(opts.connectionId) ?? null)
    : findListenerConnectionByTransport(runtime.listener, socket);
  if (
    opts?.connectionId &&
    !originConnection &&
    getListenerTransportKind(socket) === "runtime"
  ) {
    if (runtime.activeConnectionId === opts.connectionId) {
      runtime.activeConnectionId = null;
    }
    return false;
  }
  const deliveryOrigin: RecoveryDeliveryOrigin | null = originConnection
    ? {
        connectionId: originConnection.id,
        connectionIdCanResume:
          originConnection.options.connectionIdCanResume !== false,
      }
    : null;
  const canRecover = opts?.dependencies?.canRecover;
  const eligibility = await resolveRecoveryEligibility(runtime, canRecover);
  if (eligibility !== "owned") {
    if (eligibility === "unavailable") return false;
    if (runtime.recoveredApprovalState === recovered) {
      clearRecoveredApprovalState(runtime);
    }
    return false;
  }
  if (!canStart()) return false;
  const scope = {
    agent_id: recovered.agentId,
    conversation_id: recovered.conversationId,
  } as const;
  if (hasInterruptedCacheForScope(runtime.listener, scope)) {
    clearRecoveredApprovalState(runtime);
    emitRuntimeStateUpdates(runtime, scope);
    return true;
  }

  const workingDirectory = getConversationWorkingDirectory(
    runtime.listener,
    recovered.agentId,
    recovered.conversationId,
  );
  let recoveryLease: TurnLease | undefined;
  let retryAfterClaimLoss = false;
  let sideEffectMayHaveRun = false;
  const acquireClaim =
    opts?.syncAuthority ??
    opts?.dependencies?.acquireRecoveryClaim ??
    acquireRecoveryClaim;
  const recoveryClaim = await acquireClaim(runtime, () => {
    retryAfterClaimLoss = !opts?.syncAuthority;
    fenceLostRecoveryClaim(runtime, recoveryLease, sideEffectMayHaveRun);
  });
  if (
    (runtime.listener.connectionId?.startsWith("conn-") && !recoveryClaim) ||
    recoveryClaim?.owned === false ||
    !canStart()
  ) {
    await recoveryClaim?.release();
    return false;
  }
  const inlineExternalTools = bindInlineExternalTools(runtime, opts);
  if (opts?.externalTools && !inlineExternalTools?.connectionId) {
    await recoveryClaim?.release();
    return false;
  }
  recoveryLease = runtime.turnLifecycle.begin({
    origin: "approval_recovery",
    inlineExternalTools,
    workingDirectory,
    initialStatus: "EXECUTING_CLIENT_SIDE_TOOL",
  });
  await opts?.onLeaseAcquired?.();
  await executeRecoveredApprovalContinuation({
    recoveryClaim,
    runtime,
    socket,
    recovered,
    decisions: [...recovered.autoDecisions],
    recoveryLease,
    workingDirectory,
    turnId: `batch-recovered-startup-${crypto.randomUUID()}`,
    processTurn,
    opts,
    deliveryOrigin,
    onSideEffectStarted: () => {
      sideEffectMayHaveRun = true;
    },
  });
  if (retryAfterClaimLoss && !runtime.listener.intentionallyClosed) {
    if (sideEffectMayHaveRun) {
      try {
        promotePreparedInputTerminals(runtime.listener, undefined, {
          agentId: runtime.agentId,
          conversationId: runtime.conversationId,
        });
        const connectionId = runtime.activeConnectionId ?? opts?.connectionId;
        if (connectionId) {
          replayPendingTurnFinishedToConnection(socket, runtime, connectionId);
        }
      } catch (error) {
        debugWarn("recovery", "Failed to replay claim-loss terminal", error);
      }
      if (runtime.recoveredApprovalState === recovered) {
        clearRecoveredApprovalState(runtime);
      }
    }
    if (runtime.listener.scheduleRecordedRecovery) {
      runtime.listener.scheduleRecordedRecovery();
    } else {
      scheduleRecoveredApprovalRetry(runtime, () =>
        startRecoveredApprovalContinuation(runtime, socket, processTurn, opts),
      );
    }
  }
  return true;
}

export async function executeRecoveredApprovalContinuation(params: {
  recorded?: { requestOtid: string };
  recoveryClaim: RecoveryAuthority | null;
  runtime: ConversationRuntime;
  socket: ListenerTransport;
  recovered: NonNullable<ConversationRuntime["recoveredApprovalState"]>;
  decisions: ApprovalDecision[];
  recoveryLease: TurnLease;
  workingDirectory: string;
  turnId: string;
  processTurn: RecoveredContinuationProcessTurn;
  opts?: RecoveredContinuationOptions;
  deliveryOrigin: RecoveryDeliveryOrigin | null;
  onSideEffectStarted: () => void;
}): Promise<void> {
  const {
    recorded,
    recoveryClaim,
    runtime,
    socket,
    recovered,
    decisions,
    recoveryLease,
    workingDirectory,
    turnId,
    processTurn,
    opts,
    deliveryOrigin,
    onSideEffectStarted,
  } = params;
  const dependencies = opts?.dependencies;
  const ensureSecretsHydrated =
    dependencies?.ensureSecretsHydrated ?? ensureSecretsHydratedForAgent;
  const ensureModAdapters =
    dependencies?.ensureModAdapters ?? ensureListenerModAdaptersForAgent;
  const prepareToolExecutionContext =
    dependencies?.prepareToolExecutionContext ??
    prepareToolExecutionContextForScope;
  const executeApprovals =
    dependencies?.executeApprovalBatch ?? executeApprovalBatch;
  const recordWork = dependencies?.recordListenerWork;
  const recoveryAuthorityStore =
    dependencies?.recoveryAuthorityStore ?? createInterruptedTurnStore();
  if (dependencies?.recoveryAuthorityStore && !recordWork) {
    throw new Error(
      "Custom recovery authority store requires matching evidence writer",
    );
  }
  if (
    recordWork &&
    !dependencies?.mergeSettledRecoveryResult &&
    !dependencies?.executeApprovalBatch &&
    decisions.some(
      (decision) => decision.type === "approve" && !decision.precomputedResult,
    )
  ) {
    throw new Error(
      "Custom recovery evidence writer requires exact-result merge capability",
    );
  }
  const scope = {
    agent_id: recovered.agentId,
    conversation_id: recovered.conversationId,
  } as const;
  const originConnectionId = deliveryOrigin?.connectionId;
  const originConnectionCanResume =
    deliveryOrigin?.connectionIdCanResume ?? true;
  let selectedDeliveryOwnerId = originConnectionId;
  const hasRecoveryOwnership = () =>
    runtime.turnLifecycle.isCurrent(recoveryLease) &&
    (!recoveryClaim || recoveryClaim.owned);
  const recoveryLineageId = recovered.recoveryLineageId ?? crypto.randomUUID();
  const evidence = createRecoveryEvidenceCheckpoint(
    runtime,
    recordWork,
    recovered.recoveryRevisionToken ?? recovered.interruptedRevision,
    recoveryLineageId,
    dependencies?.mergeSettledRecoveryResult,
    dependencies?.recoveryAuthorityStore !== undefined,
  );
  const canStartTool = () =>
    hasRecoveryOwnership() &&
    (!recorded ||
      recoveryAuthorityStore.readRecoverySnapshot(
        recovered.agentId,
        recovered.conversationId,
        recoveryLineageId,
      )?.revisionToken === evidence.revision);
  const interruptedTerminalRevision = () =>
    recovered.recoveryUsesIndependentSuccessor
      ? recovered.interruptedRevision
      : evidence.revision;
  const finishRecoveredTurn = createRecoveredTurnFinalizer({
    runtime,
    recoveryLease,
    recovered,
    getInterruptedRevision: interruptedTerminalRevision,
    getAuthorityRevision: () => evidence.revision,
    authorityStore: recoveryAuthorityStore,
    canCommit: hasRecoveryOwnership,
  });
  const shouldInterruptDelivery = () =>
    recoveryLease.signal.aborted || !hasRecoveryOwnership();
  const getDeliveryOwnerId = (): string | null => {
    if (
      originConnectionId &&
      (!runtime.activeConnectionId ||
        runtime.activeConnectionId === originConnectionId)
    ) {
      const directOrigin = runtime.listener.connections.get(originConnectionId);
      const directOriginTransport =
        directOrigin?.streamWriter ?? directOrigin?.writer;
      if (
        directOrigin?.initialized &&
        directOriginTransport &&
        isListenerTransportOpen(directOriginTransport) &&
        !getOutboundQueueStats(directOriginTransport).killed
      ) {
        selectedDeliveryOwnerId = originConnectionId;
        return originConnectionId;
      }
    }
    const subscribers = getSubscribedListenerConnections(
      runtime.listener,
      scope,
    ).filter(
      (connection) =>
        !getOutboundQueueStats(connection.streamWriter ?? connection.writer)
          .killed,
    );
    const preferred = runtime.activeConnectionId ?? originConnectionId;
    if (preferred && subscribers.some(({ id }) => id === preferred)) {
      selectedDeliveryOwnerId = preferred;
      return preferred;
    }
    if (originConnectionCanResume && originConnectionId) return null;
    const replacementId = subscribers[0]?.id ?? null;
    if (replacementId && originConnectionCanResume === false) {
      runtime.activeConnectionId = replacementId;
    }
    if (replacementId) selectedDeliveryOwnerId = replacementId;
    return replacementId;
  };
  const awaitRecoveryDeliveries = (
    deliveries: ReturnType<typeof emitToolExecutionFinishedEvents>,
  ): Promise<"sent" | "interrupted"> => {
    if (!deliveryOrigin) {
      return (async () => {
        for (const delivery of deliveries) {
          const settlements = await Promise.all(
            delivery.receipts.map((receipt) => receipt.settlement),
          );
          if (settlements.some((settlement) => settlement === "dropped")) {
            return "interrupted" as const;
          }
        }
        return "sent" as const;
      })();
    }
    runtime.pendingTerminalDeliveryCount += 1;
    return awaitOrderedOutboundDeliveries({
      deliveries,
      getOwnerId: getDeliveryOwnerId,
      getGeneration: (id) => runtime.listener.connections.get(id),
      shouldInterrupt: shouldInterruptDelivery,
      ...(originConnectionCanResume === false
        ? { ownerWaitTimeoutMs: OUTBOUND_QUEUE_LIMITS.MAX_BACKPRESSURE_MS }
        : {}),
    }).finally(() => {
      runtime.pendingTerminalDeliveryCount = Math.max(
        0,
        runtime.pendingTerminalDeliveryCount - 1,
      );
    });
  };
  let continuationFinalized = false;
  let sideEffectStarted = false;
  const continuationOtid = recorded?.requestOtid ?? crypto.randomUUID();
  let claimSettled = false;
  try {
    if (!hasRecoveryOwnership()) return;
    const approvedDecisions = decisions.filter(
      (decision): decision is Extract<ApprovalDecision, { type: "approve" }> =>
        decision.type === "approve",
    );
    const approvedToolCallIds = approvedDecisions.map(
      (decision) => decision.approval.toolCallId,
    );

    runtime.turnLifecycle.setExecutingToolCallIds(
      recoveryLease,
      approvedToolCallIds,
    );
    emitRuntimeStateUpdates(runtime, scope);
    const executionRunId = runtime.activeRunId ?? undefined;
    emitToolExecutionStartedEvents(socket, runtime, {
      toolCalls: approvedDecisions.map((decision) => ({
        toolCallId: decision.approval.toolCallId,
        toolName: decision.approval.toolName,
        toolArgs: decision.approval.toolArgs,
      })),
      runId: executionRunId,
      agentId: recovered.agentId,
      conversationId: recovered.conversationId,
    });
    const emitToolExecutionOutput = createToolExecutionOutputEmitter(
      socket,
      runtime,
      {
        runId: executionRunId,
        agentId: recovered.agentId,
        conversationId: recovered.conversationId,
        shouldEmit: hasRecoveryOwnership,
      },
    );
    let transientTools = false;
    let approvalResults: Awaited<ReturnType<typeof executeApprovalBatch>>;
    try {
      const modAdapters = await ensureModAdapters(
        runtime.listener,
        recovered.agentId,
      );
      if (!hasRecoveryOwnership()) {
        return;
      }
      if (recorded && !recoveryLease.inlineExternalTools) {
        transientTools = await publishChannelRuntimeToolsForTurn(
          runtime.listener,
          scope,
        );
        if (!hasRecoveryOwnership()) return;
      }
      const preparedToolContext = await prepareToolExecutionContext({
        ...resolveRuntimeToolContextOptions(
          runtime.listener,
          scope,
          recoveryLease,
          selectedDeliveryOwnerId ?? opts?.connectionId,
        ),
        connectionId: resolveTurnExecutionConnectionId(
          runtime.listener,
          scope,
          opts?.connectionId,
        ),
        agentId: recovered.agentId,
        conversationId: recovered.conversationId,
        actingUserId: recovered.actingUserId,
        suppressActingUserFallback: recovered.actingUserId === undefined,
        workingDirectory,
        permissionModeState: getOrCreateConversationPermissionModeStateRef(
          runtime.listener,
          recovered.agentId,
          recovered.conversationId,
        ),
        modContext: createListenerAgentModContext(recovered.agentId),
        modAdapters,
        shouldEnqueueBackground: captureNotificationWait(
          runtime.listener,
          scope,
        ),
        modEvents: createListenerModEvents(modAdapters),
      });
      const toolContextId = preparedToolContext.preparedToolContext.contextId;
      runtime.turnLifecycle.ownToolExecutionContext(
        recoveryLease,
        toolContextId,
      );
      if (!hasRecoveryOwnership()) {
        return;
      }
      runtime.currentToolset = preparedToolContext.toolset;
      runtime.currentToolsetPreference = preparedToolContext.toolsetPreference;
      runtime.currentLoadedTools =
        preparedToolContext.preparedToolContext.loadedToolNames;
      if (
        recovered.agentId &&
        approvedDecisions.some(
          ({ approval }) =>
            !isRemoteExternalTool(approval.toolName, toolContextId),
        )
      ) {
        await ensureSecretsHydrated(runtime.listener, recovered.agentId);
        if (!hasRecoveryOwnership()) return;
      }
      const effectBoundary = createRecoveredApprovalEffectBoundary({
        decisions,
        ownsClaim: hasRecoveryOwnership,
        checkpoint: (results, unstartedToolCallIds, phase) =>
          evidence.write(
            { results, unstartedToolCallIds },
            phase === "before"
              ? "before_tool_execution"
              : "after_tool_execution",
            phase === "before" ? { shouldContinue: canStartTool } : undefined,
          ),
        onCrossed: () => {
          sideEffectStarted = true;
          onSideEffectStarted();
        },
        checkpointExactResult: (result) =>
          evidence.checkpointSettledResult(result),
      });
      if (!recorded) {
        await evidence.write(
          {
            toolCallIds: decisions.map(({ approval }) => approval.toolCallId),
            results: effectBoundary.initialResults,
            unstartedToolCallIds: effectBoundary.initialUnstartedToolCallIds,
            requestOtid: continuationOtid,
            recoveryClaimCompletion: {
              lineageId: recoveryLineageId,
              state: "running",
              effectToolCallIds: decisions.map(
                ({ approval }) => approval.toolCallId,
              ),
              effectRunId: runtime.activeRunId,
              effectRequestOtid: continuationOtid,
              effectWorkingDirectory: workingDirectory,
              effectActingUserId: recovered.actingUserId ?? null,
              effectResults: effectBoundary.initialResults,
              effectUnstartedToolCallIds:
                effectBoundary.initialUnstartedToolCallIds,
              effectInputIdentities: [
                ...(recovered.durableInputIdentities ?? []),
              ],
              effectTerminalConsumerIds: [
                ...(recovered.terminalConsumerIds ?? []),
              ],
              effectTeleport: undefined,
            },
          },
          "before_tool_execution",
          { shouldContinue: hasRecoveryOwnership },
        );
      }
      if (!hasRecoveryOwnership()) return;
      try {
        approvalResults = await executeApprovals(decisions, undefined, {
          abortSignal: recoveryLease.signal,
          onStreamingOutput: emitToolExecutionOutput,
          toolContextId: preparedToolContext.preparedToolContext.contextId,
          workingDirectory,
          parentScope:
            recovered.agentId && recovered.conversationId
              ? {
                  agentId: recovered.agentId,
                  conversationId: recovered.conversationId,
                }
              : undefined,
          beforeToolExecution: effectBoundary.beforeToolExecution,
          afterToolExecution: effectBoundary.afterToolExecution,
          executeTool: dependencies?.executeTool,
        });
      } catch (error) {
        if (effectBoundary.claimLost) return;
        if (recorded) throw error;
        await evidence.write(
          {
            unstartedToolCallIds: effectBoundary.unstartedToolCallIds,
            results: [
              ...effectBoundary.results,
              ...recoveredApprovalFailureResults(decisions, error).filter(
                (result) =>
                  !effectBoundary.results.some(
                    (saved) => saved.tool_call_id === result.tool_call_id,
                  ),
              ),
            ],
          },
          "after_tool_execution",
        );
        throw error;
      }
      await evidence.write(
        {
          results: effectBoundary.results,
          unstartedToolCallIds: effectBoundary.unstartedToolCallIds,
        },
        "after_tool_execution",
      );
    } catch (error) {
      emitToolExecutionOutput.flush();
      if (hasRecoveryOwnership()) {
        const abortedDeliveries = emitToolExecutionAbortedEvents(
          socket,
          runtime,
          {
            toolCallIds: approvedToolCallIds,
            runId: executionRunId,
            agentId: recovered.agentId,
            conversationId: recovered.conversationId,
          },
        );
        await awaitRecoveryDeliveries(abortedDeliveries);
      }
      throw error;
    } finally {
      emitToolExecutionOutput.flush();
      if (transientTools)
        await releaseChannelRuntimeToolsForTurn(runtime.listener, scope);
    }
    if (!hasRecoveryOwnership()) {
      return;
    }

    const terminalDeliveries = emitToolExecutionFinishedEvents(
      socket,
      runtime,
      {
        approvals: approvalResults,
        runId: executionRunId,
        agentId: recovered.agentId,
        conversationId: recovered.conversationId,
      },
    );
    terminalDeliveries.push(
      ...emitInterruptToolReturnMessage(
        socket,
        runtime,
        approvalResults,
        executionRunId,
        "tool-return",
      ),
    );
    if ((await awaitRecoveryDeliveries(terminalDeliveries)) === "interrupted") {
      if (runtime.turnLifecycle.isCurrent(recoveryLease)) {
        runtime.turnLifecycle.markTransportInterruption(recoveryLease);
        populateInterruptQueue(runtime, {
          lastExecutionResults: approvalResults,
          lastExecutingToolCallIds: [],
          lastNeedsUserInputToolCallIds: [],
          agentId: recovered.agentId,
          conversationId: recovered.conversationId,
          requestOtid: continuationOtid,
        });
        runtime.turnLifecycle.setExecutingToolCallIds(recoveryLease, []);
        if (runtime.recoveredApprovalState === recovered) {
          clearRecoveredApprovalState(runtime);
        }
        finishRecoveredTurn({
          stopReason: recoveryLease.signal.aborted ? "cancelled" : "error",
          socket,
          agentId: recovered.agentId,
          conversationId: recovered.conversationId,
          turnId,
        });
        runtime.listener.scheduleRecordedRecovery?.(runtime);
      }
      return;
    }

    runtime.turnLifecycle.setExecutingToolCallIds(recoveryLease, []);
    setTurnLoopStatus(runtime, recoveryLease, "SENDING_API_REQUEST", scope);
    if (!hasRecoveryOwnership()) {
      return;
    }
    emitRuntimeStateUpdates(runtime, scope);

    const continuationInput = createTurnInputState([
      {
        type: "approval",
        approvals: approvalResults,
        otid: continuationOtid,
      },
    ]);
    const continuationBatchId = `batch-recovered-${crypto.randomUUID()}`;
    const continuationCorrelation: TurnCorrelation | undefined = undefined;
    const continuationOwnership = createTurnDurabilityOwnership();
    continuationOwnership.recordInput(recovered);

    if (!hasRecoveryOwnership()) {
      runtime.dequeuedClientMessageIdsByBatchId.delete(continuationBatchId);
      runtime.dequeuedInputIdentitiesByBatchId.delete(continuationBatchId);
      return;
    }

    const continuationConnectionId =
      selectedDeliveryOwnerId ?? opts?.connectionId;
    const continuationActingUserId = recovered.actingUserId;
    await processTurn(
      {
        type: "message",
        agentId: recovered.agentId,
        conversationId: recovered.conversationId,
        actingUserId: continuationActingUserId,
        suppressActingUserFallback: continuationActingUserId === undefined,
        connectionId: continuationConnectionId,
        processOwnedTurn: !continuationConnectionId,
        durableInputIdentities: continuationOwnership.durableInputIdentities,
        terminalConsumerIds: continuationOwnership.terminalConsumerIds,
        messages: continuationInput.messages,
      },
      socket,
      runtime,
      opts?.onStatusChange,
      continuationConnectionId,
      continuationBatchId,
      recoveryLease,
      continuationCorrelation,
      hasRecoveryOwnership,
      !recorded,
      evidence.revision,
      recoveryClaim !== null,
      recoveryLineageId,
      recovered.recoveryUsesIndependentSuccessor
        ? recovered.interruptedRevision
        : undefined,
      recoveryAuthorityStore,
      recordWork,
    );

    if (recorded) return;
    if (runtime.turnLifecycle.isCurrent(recoveryLease)) {
      throw new Error("Recovered continuation returned without finalizing");
    }
    if (runtime.turnLifecycle.kind !== "idle") {
      return;
    }
    continuationFinalized = true;
    if (runtime.turnLifecycle.isTransportInterruptedRecovery(recoveryLease)) {
      if (runtime.recoveredApprovalState === recovered) {
        clearRecoveredApprovalState(runtime);
      }
      await recoveryClaim?.release();
      claimSettled = true;
      runtime.listener.scheduleRecordedRecovery?.(runtime);
      return;
    }
    if (recoveryClaim) {
      const completed = recoveryAuthorityStore.readRecoverySnapshot(
        runtime.agentId ?? "",
        runtime.conversationId,
        recoveryLineageId,
      )?.record;
      if (!completed) {
        claimSettled = await recoveryClaim.complete();
        if (!claimSettled) return;
      } else {
        if (
          !completed.revision ||
          completed.recoveryClaimCompletion?.lineageId !== recoveryLineageId
        ) {
          await recoveryClaim.release();
          claimSettled = true;
          runtime.listener.scheduleRecordedRecovery?.(runtime);
          return;
        }
        const pendingCompletionRevision = markRecoveryClaimCompletionPending(
          recoveryAuthorityStore,
          completed,
          evidence.revision ?? undefined,
        )?.revision;
        if (!pendingCompletionRevision) {
          await recoveryClaim.release();
          claimSettled = true;
          runtime.listener.scheduleRecordedRecovery?.(runtime);
          return;
        }
        claimSettled = await recoveryClaim.complete();
        if (!claimSettled) return;
        const retirement = pendingCompletionRevision
          ? retireAcknowledgedRecoveryClaim(recoveryAuthorityStore, {
              agentId: completed.agentId,
              conversationId: completed.conversationId,
              lineageId: recoveryLineageId,
              pendingRevision: pendingCompletionRevision,
            })
          : "failed";
        if (retirement === "failed" || retirement === "preserved") {
          runtime.listener.scheduleRecordedRecovery?.(runtime);
        }
      }
    } else {
      claimSettled = true;
    }

    if (runtime.recoveredApprovalState === recovered) {
      clearRecoveredApprovalState(runtime);
    }
    scheduleQueuePump(
      runtime,
      socket,
      (opts ?? {}) as StartListenerOptions,
      (queued, batch) =>
        processTurn(
          queued,
          socket,
          runtime,
          opts?.onStatusChange,
          queued.connectionId ?? opts?.connectionId,
          batch.batchId,
        ),
    );
    return;
  } catch (error) {
    if (recorded || continuationFinalized) {
      throw error;
    }
    if (!hasRecoveryOwnership()) {
      return;
    }
    const stopReason = recoveryLease.signal.aborted ? "cancelled" : "error";
    finishRecoveredTurn({
      stopReason,
      socket,
      agentId: recovered.agentId,
      conversationId: recovered.conversationId,
      turnId,
      error:
        stopReason === "error"
          ? getTranscriptLoopErrorMessage({
              error,
              message: error instanceof Error ? error.message : String(error),
            })
          : undefined,
    });
    throw error;
  } finally {
    if (!recorded && recoveryClaim && !claimSettled) {
      if (sideEffectStarted) recoveryClaim.abandon();
      else await recoveryClaim.release();
    }
    if (
      recoveryClaim &&
      !recoveryClaim.owned &&
      runtime.turnLifecycle.isCurrent(recoveryLease)
    ) {
      runtime.turnLifecycle.finish(recoveryLease, "cancelled");
    }
  }
}
