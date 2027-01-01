import type { StopReasonType } from "@/types/protocol_v2";
import {
  emitLoopErrorNotice,
  getTranscriptLoopErrorMessage,
} from "./recoverable-notices";
import type { ListenerTransport } from "./transport";
import type { finishListenerTurn } from "./turn-terminal";
import type { ConversationRuntime } from "./types";

export function finalizeHandledRecoveryTurn(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  params: {
    drainResult: { stopReason?: string | null };
    agentId?: string | null;
    conversationId: string;
    turnId: string;
  },
  finalize: (
    options: Parameters<typeof finishListenerTurn>[2],
  ) => ReturnType<typeof finishListenerTurn>,
): ReturnType<typeof finishListenerTurn> {
  if (params.drainResult.stopReason === "end_turn") {
    return finalize({
      stopReason: "end_turn",
      socket,
      agentId: params.agentId,
      conversationId: params.conversationId,
      turnId: params.turnId,
    });
  }
  if (params.drainResult.stopReason === "cancelled") {
    return finalize({
      stopReason: "cancelled",
      socket,
      runId: runtime.activeRunId,
      agentId: params.agentId ?? undefined,
      conversationId: params.conversationId,
      turnId: params.turnId,
    });
  }
  const terminalStopReason =
    (params.drainResult.stopReason as StopReasonType) || "error";
  const noticeParams = {
    message: `Recovery continuation ended unexpectedly: ${terminalStopReason}`,
    agentId: params.agentId,
    conversationId: params.conversationId,
  };
  const terminalRunId = runtime.activeRunId || undefined;
  const transition = finalize({
    stopReason: terminalStopReason,
    socket,
    agentId: params.agentId,
    conversationId: params.conversationId,
    turnId: params.turnId,
    error: getTranscriptLoopErrorMessage(noticeParams),
  });
  if (!transition.finished) return transition;
  emitLoopErrorNotice(socket, runtime, {
    ...noticeParams,
    stopReason: terminalStopReason,
    isTerminal: true,
    runId: terminalRunId,
  });
  return transition;
}
