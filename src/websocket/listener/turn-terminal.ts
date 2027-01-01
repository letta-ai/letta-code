import { retireMcpOriginatorTokenOnTerminal } from "@/agent/mcp-originator-tokens";
import type { Buffers } from "@/cli/helpers/accumulator";
import { reportFilesystemDiskFull } from "@/telemetry/sandbox-failure-reporting";
import type { UsageStatistics } from "@/types/protocol";
import type { StopReasonType } from "@/types/protocol_v2";
import { debugWarn } from "@/utils/debug";
import { planRetirements } from "@/websocket/listener/state/journal-retirement";
import { TO_SUBSCRIBERS } from "./connection";
import { snapshotInputTerminalConsumers } from "./input-terminal-consumer-snapshot";
import {
  claimPreparedInputTerminalIfCurrent,
  completePreparedInputTerminal,
  loadPreparedInputTerminals,
  prepareInputTerminal,
  terminalMessageWithoutConsumers,
} from "./input-terminal-journal";
import { readInterruptedTurn } from "./interrupted-turn-read";
import {
  createInterruptedTurnStore,
  forgetListenerWork,
} from "./interrupted-turn-record";
import { runDetachedListenerTask } from "./listener-task";
import {
  emitInterruptedStatusDelta,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import { emitLoopErrorNotice } from "./recoverable-notices";
import {
  TeleportIntentUnavailableError,
  TeleportTerminalConsumerRaceError,
} from "./teleport-terminal-transfer";
import type { ListenerTransport } from "./transport";
import {
  type createTurnFinishedStore,
  emitDurableTurnFinished,
  getTurnFinishedOwner,
  prepareTurnFinished,
  type ReplayableTurnFinished,
} from "./turn-finished-replay";
import type { TurnFinishTransition, TurnLease } from "./turn-lifecycle";
import type {
  ConversationRuntime,
  DurablePreparedInputTerminal,
  InputIdentity,
} from "./types";

export function buildTurnUsage(usage: Buffers["usage"]): UsageStatistics {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
    step_count: usage.stepCount,
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_tokens: usage.cacheWriteTokens,
    reasoning_tokens: usage.reasoningTokens,
    ...(usage.contextTokens !== undefined
      ? { context_tokens: usage.contextTokens }
      : {}),
  };
}

export function finishListenerTurn(
  runtime: ConversationRuntime,
  lease: TurnLease,
  options: {
    stopReason: StopReasonType;
    socket?: ListenerTransport;
    runId?: string | null;
    agentId?: string | null;
    conversationId: string;
    turnId?: string;
    error?: string;
    errorNotice?: Omit<
      Parameters<typeof emitLoopErrorNotice>[2],
      "stopReason" | "isTerminal"
    >;
    usage?: UsageStatistics;
    terminalConsumerIds?: readonly string[];
    mcpOriginatorSuperRunId?: string;
    durableInputIdentities?: readonly InputIdentity[];
    canCommit?: () => boolean;
    forgetWork?: () => void;
    turnFinishedStore?: ReturnType<typeof createTurnFinishedStore>;
    prepareInputTerminal?: typeof prepareInputTerminal;
    completePreparedInputTerminal?: typeof completePreparedInputTerminal;
    onBeforePrepareInputTerminal?: (
      terminal: DurablePreparedInputTerminal,
    ) => string | false | undefined;
    validatePreparedInputTerminal?: (
      terminal: DurablePreparedInputTerminal,
    ) => boolean;
    persistTerminalWithoutConsumers?: boolean;
    teleportHandoff?: boolean;
    expectedInterruptedRevision?: string;
    readInterruptedRevision?: () => string | undefined;
    expectedInterruptedAuthorityRevision?: string;
    readInterruptedAuthorityRevision?: () => string | undefined;
    recoveryLineageId?: string;
    recoveryAuthorityGuard?: Pick<
      ReturnType<typeof createInterruptedTurnStore>,
      "withRecoveryAuthority"
    >;
  },
): TurnFinishTransition {
  const rejectedCommit = (): TurnFinishTransition => ({
    finished: false,
    previousKind: null,
    runId: null,
    interruptionCause: null,
  });
  if (!runtime.turnLifecycle.isCurrent(lease)) {
    return runtime.turnLifecycle.finish(lease, options.stopReason);
  }
  if (options.canCommit && !options.canCommit()) {
    return rejectedCommit();
  }
  const interruptedRecovery =
    runtime.turnLifecycle.isTransportInterruptedRecovery(lease);
  const interruptedMessage =
    !interruptedRecovery &&
    runtime.turnLifecycle.getInterruptionCause(lease) === "transport" &&
    options.expectedInterruptedRevision !== undefined &&
    !options.recoveryLineageId;
  if (interruptedMessage || interruptedRecovery) {
    const transition = runtime.turnLifecycle.finish(lease, options.stopReason);
    runtime.activeConnectionId = null;
    if (interruptedMessage) {
      runtime.pendingApprovalBatchByToolCallId.clear();
      runtime.approvalMessageIdByToolCallId.clear();
      runtime.listener.scheduleRecordedRecovery?.(runtime);
    }
    if (transition.previousKind === "active") {
      emitRuntimeStateUpdates(runtime, {
        agent_id: options.agentId ?? null,
        conversation_id: options.conversationId,
      });
    }
    return transition;
  }
  const turnFinishedMessage: ReplayableTurnFinished | null =
    options.socket && options.turnId
      ? {
          type: "turn_finished",
          turn_id: options.turnId,
          stop_reason: options.stopReason,
          ...(options.terminalConsumerIds?.length
            ? {
                terminal_consumer_ids: [
                  ...new Set(options.terminalConsumerIds),
                ],
              }
            : {}),
          ...((options.runId ?? runtime.activeRunId)
            ? { run_id: options.runId ?? runtime.activeRunId ?? undefined }
            : {}),
          ...(options.error ? { error: options.error } : {}),
          ...(options.usage ? { usage: options.usage } : {}),
        }
      : null;
  const readRevision =
    options.readInterruptedRevision ??
    (() => readInterruptedTurn(runtime)?.revision);
  const interruptedRevision = readRevision();
  let expectedAuthorityRevision =
    options.expectedInterruptedAuthorityRevision ??
    options.expectedInterruptedRevision;
  const readAuthorityRevision =
    options.readInterruptedAuthorityRevision ?? readRevision;
  if (
    expectedAuthorityRevision !== undefined &&
    readAuthorityRevision() !== expectedAuthorityRevision
  ) {
    return rejectedCommit();
  }
  reportFilesystemDiskFull(
    options.errorNotice?.error,
    runtime,
    "listener_turn",
    runtime.activeWorkingDirectory ?? undefined,
  );
  const ownsInterruptedRevision = () => {
    if (options.canCommit && !options.canCommit()) return false;
    return (
      expectedAuthorityRevision === undefined ||
      readAuthorityRevision() === expectedAuthorityRevision
    );
  };
  const terminalOwner = getTurnFinishedOwner(runtime, interruptedRevision);
  if (
    interruptedRevision &&
    expectedAuthorityRevision &&
    options.recoveryLineageId
  ) {
    terminalOwner.recoveryLineageId = options.recoveryLineageId;
    terminalOwner.interruptedAuthorityRevision = expectedAuthorityRevision;
  }
  if (turnFinishedMessage && options.onBeforePrepareInputTerminal) {
    const consumers = snapshotInputTerminalConsumers(
      runtime,
      options.durableInputIdentities ?? [],
      turnFinishedMessage.terminal_consumer_ids ?? [],
    );
    if (consumers.length) turnFinishedMessage.terminal_consumer_ids = consumers;
  }
  const identitylessConsumerTerminal =
    !!turnFinishedMessage?.terminal_consumer_ids?.length &&
    (options.durableInputIdentities?.length ?? 0) === 0;
  if (identitylessConsumerTerminal && terminalOwner.connectionId === null) {
    terminalOwner.canRotate = true;
  }
  let preparedTurnFinished: ReturnType<typeof prepareTurnFinished> | null =
    null;
  const inputTerminal: DurablePreparedInputTerminal | undefined =
    turnFinishedMessage
      ? {
          scope: {
            agentId: runtime.agentId,
            conversationId: runtime.conversationId,
          },
          message: turnFinishedMessage,
          owner: terminalOwner,
          ...(options.persistTerminalWithoutConsumers
            ? { persistWithoutConsumers: true }
            : {}),
          ...(options.teleportHandoff
            ? { suppressConsumerPublication: true }
            : {}),
        }
      : undefined;
  if (inputTerminal && options.onBeforePrepareInputTerminal) {
    const nextRevision = options.onBeforePrepareInputTerminal(inputTerminal);
    if (nextRevision === false) throw new TeleportIntentUnavailableError();
    if (nextRevision) {
      terminalOwner.interruptedRevision = nextRevision;
      if (
        !options.readInterruptedAuthorityRevision ||
        readAuthorityRevision() === nextRevision
      ) {
        expectedAuthorityRevision = nextRevision;
        terminalOwner.interruptedAuthorityRevision = nextRevision;
      }
    }
  }
  const state = runtime.listener.acceptedInputDispositionLedger?.journal?.store;
  const retirement = planRetirements(
    state,
    runtime.key,
    [options.mcpOriginatorSuperRunId],
    "terminal",
  );
  let recorded = false;
  const companion = retirement && {
    ops: retirement.ops,
    installed() {
      recorded = true;
    },
  };
  let preparedValidationRejected = false;
  if (
    inputTerminal &&
    !(options.prepareInputTerminal ?? prepareInputTerminal)(
      runtime,
      options.durableInputIdentities ?? [],
      inputTerminal,
      {
        companion,
        onPrepared: options.validatePreparedInputTerminal
          ? (terminal) => {
              const valid =
                options.validatePreparedInputTerminal?.(terminal) === true;
              preparedValidationRejected = !valid;
              return valid;
            }
          : undefined,
      },
    )
  ) {
    if (preparedValidationRejected) {
      throw new TeleportTerminalConsumerRaceError();
    }
    runtime.turnLifecycle.finish(lease, options.stopReason);
    throw new Error("Failed to atomically prepare accepted-input terminal");
  }
  if (!ownsInterruptedRevision()) {
    return rejectedCommit();
  }
  const deferUntilReplayOwner =
    !options.teleportHandoff &&
    runtime.listener.connectionId?.startsWith("conn-") === true &&
    !!turnFinishedMessage?.terminal_consumer_ids?.length &&
    terminalOwner.connectionId === null &&
    !identitylessConsumerTerminal &&
    !options.turnFinishedStore;
  const authorityGuard =
    options.recoveryAuthorityGuard ??
    (!options.readInterruptedRevision &&
    !options.readInterruptedAuthorityRevision
      ? createInterruptedTurnStore()
      : undefined);
  let guardDirectPublication = false;
  try {
    if (
      !options.prepareInputTerminal &&
      !deferUntilReplayOwner &&
      (turnFinishedMessage?.terminal_consumer_ids?.length ||
        options.persistTerminalWithoutConsumers)
    ) {
      const preparedInputTerminal = loadPreparedInputTerminals(
        runtime.listener,
        runtime.key,
      ).find(
        (prepared) =>
          prepared.scope.agentId === runtime.agentId &&
          prepared.scope.conversationId === runtime.conversationId &&
          prepared.owner.terminalIdentity === terminalOwner.terminalIdentity,
      );
      if (preparedInputTerminal) {
        if (
          !claimPreparedInputTerminalIfCurrent(
            runtime.listener,
            preparedInputTerminal,
            [],
            authorityGuard,
          )
        ) {
          throw new Error(
            "Failed to claim accepted-input terminal publication",
          );
        }
      } else if (
        options.recoveryLineageId &&
        expectedAuthorityRevision &&
        authorityGuard?.withRecoveryAuthority
      ) {
        guardDirectPublication = true;
      }
    }
  } catch (error) {
    runtime.turnLifecycle.finish(lease, options.stopReason);
    throw error;
  }
  try {
    const persistTerminal = () => {
      if (!turnFinishedMessage || deferUntilReplayOwner) return null;
      const durableMessage = options.teleportHandoff
        ? terminalMessageWithoutConsumers(turnFinishedMessage)
        : turnFinishedMessage;
      return prepareTurnFinished(
        runtime,
        durableMessage,
        options.turnFinishedStore,
        terminalOwner,
        options.persistTerminalWithoutConsumers || identitylessConsumerTerminal,
        companion,
      );
    };
    if (
      guardDirectPublication &&
      authorityGuard?.withRecoveryAuthority &&
      options.recoveryLineageId &&
      expectedAuthorityRevision
    ) {
      const guarded = authorityGuard.withRecoveryAuthority({
        agentId: runtime.agentId ?? "",
        conversationId: runtime.conversationId,
        lineageId: options.recoveryLineageId,
        expectedRevision: expectedAuthorityRevision,
        action: () => {
          preparedTurnFinished = persistTerminal();
          return true;
        },
      });
      if (!guarded)
        throw new Error("Recovery authority changed before terminal");
    } else {
      preparedTurnFinished = persistTerminal();
    }
    if (!ownsInterruptedRevision()) return rejectedCommit();
    if (
      turnFinishedMessage &&
      !deferUntilReplayOwner &&
      !(options.completePreparedInputTerminal ?? completePreparedInputTerminal)(
        runtime,
        options.durableInputIdentities ?? [],
        turnFinishedMessage.turn_id,
      )
    ) {
      throw new Error("Failed to promote accepted-input terminal");
    }
  } catch (error) {
    runtime.turnLifecycle.finish(lease, options.stopReason);
    throw error;
  }
  const mayEmit = ownsInterruptedRevision();
  if (!mayEmit) {
    return rejectedCommit();
  }
  const transition = runtime.turnLifecycle.finish(lease, options.stopReason);
  if (!transition.finished) {
    return transition;
  }
  if (state && companion && !recorded) {
    state.apply(state.revision, companion.ops);
    companion.installed();
  }
  if (options.mcpOriginatorSuperRunId) {
    runDetachedListenerTask("retire_mcp_originator_on_terminal", () =>
      retireMcpOriginatorTokenOnTerminal(options.mcpOriginatorSuperRunId),
    );
  }
  if (mayEmit && options.socket && options.errorNotice) {
    const runId =
      options.errorNotice.runId ?? options.runId ?? transition.runId;
    const message = emitLoopErrorNotice(options.socket, runtime, {
      ...options.errorNotice,
      stopReason: options.stopReason,
      isTerminal: true,
      runId,
      agentId: options.agentId,
      conversationId: options.conversationId,
    });
    runtime.lastTerminalLoopErrorMessage =
      message ?? options.errorNotice.message;
    runtime.lastTerminalLoopErrorRunId = runId ?? null;
  }

  if (
    options.stopReason === "cancelled" &&
    transition.previousKind === "active" &&
    options.socket &&
    mayEmit
  ) {
    emitInterruptedStatusDelta(options.socket, runtime, {
      runId: options.runId ?? transition.runId,
      agentId: options.agentId,
      conversationId: options.conversationId,
    });
  }

  if (mayEmit && transition.previousKind === "active") {
    emitRuntimeStateUpdates(runtime, {
      agent_id: options.agentId ?? null,
      conversation_id: options.conversationId,
    });
  }
  if (
    mayEmit &&
    options.socket &&
    turnFinishedMessage &&
    preparedTurnFinished &&
    !options.teleportHandoff
  ) {
    emitDurableTurnFinished(
      options.socket,
      runtime,
      turnFinishedMessage,
      TO_SUBSCRIBERS,
      options.turnFinishedStore,
      preparedTurnFinished,
    );
  }
  if (
    options.stopReason === "end_turn" ||
    (options.stopReason === "cancelled" &&
      transition.interruptionCause !== "transport")
  ) {
    try {
      (
        options.forgetWork ??
        (() => forgetListenerWork(runtime, interruptedRevision ?? null))
      )();
    } catch (error) {
      debugWarn("recovery", "Failed to retire completed listener work", error);
    }
  }
  runtime.activeConnectionId = null;
  return transition;
}
