import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { normalizeStreamErrorTypeToStopReason } from "@/agent/turn-recovery-policy";
import { createBuffers } from "@/cli/helpers/accumulator";
import { drainStreamWithResume } from "@/cli/helpers/stream";
import type { StreamDelta } from "@/types/protocol_v2";
import { normalizeCloudRetryWireMessage } from "./cloud-retry-message";
import { LISTENER_STREAM_RESUME_POLICY } from "./constants";
import { normalizeToolReturnWireMessage } from "./interrupts";
import {
  emitCanonicalMessageDelta,
  emitLoopStatusUpdate,
} from "./protocol-outbound";
import { emitLoopErrorNotice } from "./recoverable-notices";

export {
  getApprovalToolCallDesyncErrorText,
  isApprovalToolCallDesyncError,
  isRetriablePostStopError,
  shouldAttemptPostStopApprovalRecovery,
} from "./recovery-error-policy";

import { finalizeHandledRecoveryTurn } from "./recovered-turn-finalizer";
import type { ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import type { TurnLease } from "./turn-lifecycle";

export { finalizeHandledRecoveryTurn };

import type { ConversationRuntime } from "./types";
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
