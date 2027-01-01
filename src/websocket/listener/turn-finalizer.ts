import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type { createBuffers } from "@/cli/helpers/accumulator";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import { getTranscriptLoopErrorMessage as getSafeTerminalError } from "@/websocket/listener/recoverable-notices";
import { evictConversationRuntimeIfIdle } from "@/websocket/listener/runtime";
import { runListenerTurnCleanup } from "@/websocket/listener/turn-cleanup";
import { releaseListenerTurnContext } from "@/websocket/listener/turn-context";
import { titleUntitledConversation } from "./conversation-title";
import {
  claimPendingTeleportAtBoundary,
  finishClaimedTeleport,
} from "./teleport";
import type { ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import type { TurnLease } from "./turn-lifecycle";
import type { createTurnOwnership } from "./turn-ownership";
import { buildTurnUsage, finishListenerTurn } from "./turn-terminal";
import type { ConversationRuntime } from "./types";

export {
  applyTurnOriginSwap,
  createQueuedTurnConsumer,
} from "./turn-ownership";

export function createTurnFinalizer(params: {
  runtime: ConversationRuntime;
  turnLease: TurnLease;
  socket: ListenerTransport;
  ownership: ReturnType<typeof createTurnOwnership>;
  turnCorrelation: TurnCorrelation;
  buffers: ReturnType<typeof createBuffers>;
  agentId: string | null;
  conversationId: string;
  getCachedAgent?: () => AgentState | null;
  terminalCommitGuard?: () => boolean;
  mcpOriginatorSuperRunId?: string;
}) {
  let finalized = false;
  const noteFinalization = (
    transition: ReturnType<typeof finishListenerTurn>,
  ) => {
    finalized ||= transition.finished;
    return transition;
  };
  const commitTurn = (options: Parameters<typeof finishListenerTurn>[2]) => {
    const transition = noteFinalization(
      finishListenerTurn(params.runtime, params.turnLease, {
        ...options,
        socket: options.socket ?? params.socket,
        turnId: params.ownership.terminalTurnId,
        mcpOriginatorSuperRunId: params.mcpOriginatorSuperRunId,
        terminalConsumerIds: params.ownership.terminalConsumerIds,
        inputIdentities: params.ownership.inputIdentities,
        ...(params.terminalCommitGuard
          ? { canCommit: params.terminalCommitGuard }
          : {}),
        ...(options.errorNotice
          ? {
              errorNotice: {
                ...options.errorNotice,
                clientMessageIds:
                  params.turnCorrelation.resolveClientMessageIds(),
              },
            }
          : {}),
        ...(params.runtime.executionSettings
          ? { usage: buildTurnUsage(params.buffers.usage) }
          : {}),
      }),
    );
    if (
      transition.finished &&
      transition.previousKind === "active" &&
      options.stopReason === "end_turn" &&
      !options.teleportHandoff
    ) {
      void titleUntitledConversation(
        params.conversationId,
        params.ownership.actingUserId,
        params.agentId,
        params.getCachedAgent?.(),
      );
    }
    return transition;
  };
  const finishTurn = (options: Parameters<typeof finishListenerTurn>[2]) => {
    const pending = params.agentId
      ? (claimPendingTeleportAtBoundary({
          listener: params.runtime.listener,
          agentId: params.agentId,
          conversationId: params.conversationId,
          activeTurn: true,
        }) ??
        claimPendingTeleportAtBoundary({
          listener: params.runtime.listener,
          agentId: params.agentId,
          conversationId: params.conversationId,
          activeTurn: false,
          drainedOnly: true,
        }))
      : null;
    return pending
      ? finishClaimedTeleport(
          params.runtime,
          pending,
          (boundaryOptions) => commitTurn({ ...options, ...boundaryOptions }),
          {
            stopReason: options.stopReason,
            canCommit: params.terminalCommitGuard,
          },
        )
      : commitTurn(options);
  };
  const finishIfInterrupted = (runId?: string | null): boolean => {
    if (
      !params.turnLease.signal.aborted &&
      params.runtime.turnLifecycle.isCurrent(params.turnLease) &&
      params.terminalCommitGuard?.() !== false
    ) {
      return false;
    }
    finishTurn({
      stopReason: "cancelled",
      socket: params.socket,
      runId,
      agentId: params.agentId,
      conversationId: params.conversationId,
    });
    return true;
  };
  async function close(
    connectionId: string | undefined,
    fallbackRunId: string | undefined,
  ) {
    const { runtime, turnLease, agentId, conversationId, socket } = params;
    const turnAbortSignal = turnLease.signal;
    if (runtime.turnLifecycle.isCurrent(turnLease)) {
      trackBoundaryError({
        errorType: "listener_turn_unfinalized_exit",
        error: new Error("Turn owner exited without a terminal transition"),
        context: "listener_turn_finalization",
        runId: runtime.activeRunId || fallbackRunId,
      });
      finishTurn({
        stopReason: turnAbortSignal.aborted ? "cancelled" : "error",
        socket,
        runId: runtime.activeRunId || fallbackRunId,
        agentId: agentId || null,
        conversationId,
        error: turnAbortSignal.aborted
          ? undefined
          : getSafeTerminalError({ message: "Unexpected turn failure" }),
      });
    }
    if (runtime.activeConnectionId === connectionId) {
      runtime.activeConnectionId = null;
    }
    try {
      await runListenerTurnCleanup({
        runtime,
        agentId,
        normalizedAgentId: agentId,
        conversationId,
        finalized,
      });
    } finally {
      releaseListenerTurnContext({ runtime, agentId, conversationId });
    }
    evictConversationRuntimeIfIdle(runtime);
  }
  return {
    close,
    finishIfInterrupted,
    finishTurn,
    finishClaimedTurn: commitTurn,
    noteFinalization,
    get finalized() {
      return finalized;
    },
  };
}
