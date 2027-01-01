import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { normalizeStreamErrorTypeToStopReason } from "@/agent/turn-recovery-policy";
import type { createBuffers } from "@/cli/helpers/accumulator";
import { drainStreamWithResume } from "@/cli/helpers/stream";
import type { StreamDelta } from "@/types/protocol_v2";
import { isCloudApiDeploymentInterrupted } from "@/utils/cloud-api-shutdown";
import { debugLog } from "@/utils/debug";
import { normalizeCloudRetryWireMessage } from "./cloud-retry-message";
import { LISTENER_STREAM_RESUME_POLICY } from "./constants";
import { boundedDisplayContent } from "./dequeued-display-content";
import { listenerWorkBudget } from "./fifo-time-slice";
import { normalizeToolReturnWireMessage } from "./interrupts";
import {
  emitCanonicalMessageDelta,
  emitLoopStatusUpdate,
} from "./protocol-outbound";
import { emitLoopErrorNotice } from "./recoverable-notices";
import { getApprovalToolCallDesyncErrorText } from "./recovery";
import type { ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import type { TurnLease } from "./turn-lifecycle";
import type { ConversationRuntime } from "./types";

export type TurnStreamDrainParams = {
  agentId: string | null;
  conversationId: string;
  turnLease: TurnLease;
  turnCorrelation: TurnCorrelation;
  msgRunIds: string[];
  runId: string | undefined;
  authorityGuard?: () => boolean;
};

export type TurnStreamDrainResult = {
  result: Awaited<ReturnType<typeof drainStreamWithResume>>;
  runId: string | undefined;
};

export async function drainTurnStreamWithEmission(
  stream: Stream<LettaStreamingResponse>,
  buffers: ReturnType<typeof createBuffers>,
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  params: TurnStreamDrainParams,
): Promise<TurnStreamDrainResult> {
  const { agentId, conversationId, turnLease, turnCorrelation, msgRunIds } =
    params;
  const turnAbortSignal = turnLease.signal;
  const ownsTurn = () =>
    !turnAbortSignal.aborted && runtime.turnLifecycle.isCurrent(turnLease);
  let runIdSent = false;
  let runId = params.runId;

  const result = await drainStreamWithResume(
    stream,
    buffers,
    () => {},
    turnAbortSignal,
    undefined,
    async ({ chunk, shouldOutput, errorInfo }) => {
      const nextSlice = listenerWorkBudget.enter();
      if (nextSlice) await nextSlice;
      if (!ownsTurn()) {
        return { shouldOutput: false, shouldAccumulate: false };
      }
      const maybeRunId = (chunk as { run_id?: unknown }).run_id;
      const hasAuthority = () => params.authorityGuard?.() !== false;
      if (
        typeof maybeRunId === "string" &&
        (!runIdSent || maybeRunId !== runId)
      ) {
        runId = maybeRunId;
        runtime.turnLifecycle.setRunId(turnLease, maybeRunId);
        turnCorrelation.observeRun(maybeRunId);
        if (!runIdSent) {
          runIdSent = true;
          msgRunIds.push(maybeRunId);
          if (hasAuthority()) {
            emitLoopStatusUpdate(socket, runtime, {
              agent_id: agentId,
              conversation_id: conversationId,
            });
          }
        }
      }
      if (!hasAuthority()) {
        return { shouldOutput: false, shouldAccumulate: false };
      }
      if (errorInfo) {
        const recoverableApprovalErrorText =
          getApprovalToolCallDesyncErrorText(errorInfo);
        const deploymentInterrupted =
          isCloudApiDeploymentInterrupted(errorInfo);
        if (
          hasAuthority() &&
          !recoverableApprovalErrorText &&
          !deploymentInterrupted
        ) {
          emitLoopErrorNotice(socket, runtime, {
            message: errorInfo.message || "Stream error",
            stopReason: normalizeStreamErrorTypeToStopReason(
              errorInfo.error_type,
            ),
            isTerminal: false,
            runId: runId || errorInfo.run_id,
            agentId,
            conversationId,
            errorInfo,
            cancelRequested: turnAbortSignal.aborted,
            abortSignal: turnAbortSignal,
          });
        } else {
          debugLog(
            "recovery",
            "Suppressing streamed recoverable error while post-stop recovery runs: %s",
            recoverableApprovalErrorText ?? errorInfo.error_code,
          );
        }
        if (deploymentInterrupted) {
          return { shouldOutput: false, shouldAccumulate: false };
        }
      }
      if (shouldOutput && hasAuthority()) {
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
              ...(chunk.message_type === "user_message"
                ? { content: boundedDisplayContent(chunk.content) }
                : {}),
              type: "message",
            } as StreamDelta,
            {
              agent_id: agentId,
              conversation_id: conversationId,
            },
          );
        }
      }

      return undefined;
    },
    runtime.contextTracker,
    undefined,
    LISTENER_STREAM_RESUME_POLICY,
  );

  return { result, runId };
}
