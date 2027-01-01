import { retireMcpOriginatorTokenOnTerminal } from "@/agent/mcp-originator-tokens";
import type { Buffers } from "@/cli/helpers/accumulator";
import type { UsageStatistics } from "@/types/protocol";
import type { StopReasonType } from "@/types/protocol_v2";
import { completeInputDispositions } from "./input-completion";
import { runDetachedListenerTask } from "./listener-task";
import {
  emitInterruptedStatusDelta,
  emitRuntimeStateUpdates,
} from "./protocol-outbound";
import { emitLoopErrorNotice } from "./recoverable-notices";
import type { ListenerTransport } from "./transport";
import { emitTurnFinished } from "./turn-finished-replay";
import type { TurnFinishTransition, TurnLease } from "./turn-lifecycle";
import type {
  ConversationRuntime,
  InputIdentity,
  PendingTeleport,
  ReplayableTurnFinished,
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
    inputIdentities?: readonly InputIdentity[];
    canCommit?: () => boolean;
    teleportHandoff?: PendingTeleport;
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
  if (runtime.turnLifecycle.isTransportInterruptedRecovery(lease)) {
    const transition = runtime.turnLifecycle.finish(lease, options.stopReason);
    runtime.activeConnectionId = null;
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
  const mayEmit = !options.teleportHandoff;
  if (turnFinishedMessage) {
    const consumers = completeInputDispositions(
      runtime,
      options.inputIdentities ?? [],
      options.terminalConsumerIds ?? [],
    );
    if (consumers.length) {
      turnFinishedMessage.terminal_consumer_ids = consumers;
      if (options.teleportHandoff)
        options.teleportHandoff.continuation = {
          approvals: options.teleportHandoff.continuation?.approvals ?? [],
          terminal_consumer_ids: consumers,
        };
    }
  }
  const transition = runtime.turnLifecycle.finish(lease, options.stopReason);
  if (!transition.finished) {
    return transition;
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
  if (mayEmit && options.socket && turnFinishedMessage)
    emitTurnFinished(options.socket, runtime, turnFinishedMessage);
  runtime.activeConnectionId = null;
  return transition;
}
