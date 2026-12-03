import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import { retireMcpOriginatorTokensOnOriginSwap } from "@/agent/mcp-originator-tokens";
import type { createBuffers } from "@/cli/helpers/accumulator";
import { rebindTurnToolContextMcpOriginator } from "@/tools/execution-context-mcp-originator";
import { titleUntitledConversation } from "./conversation-title";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { runDetachedListenerTask } from "./listener-task";
import { getEffectiveMcpOriginatorId } from "./mcp-originator-scope";
import type {
  RecoveryAuthorityStore,
  RecoveryEvidenceWriter,
} from "./recovery-evidence";
import {
  claimPendingTeleportAtBoundary,
  finishClaimedTeleport,
} from "./teleport";
import type { ListenerTransport } from "./transport";
import type { TurnCorrelation } from "./turn-correlation";
import {
  checkpointTurnInputOwnership,
  type createTurnDurabilityOwnership,
} from "./turn-durability-ownership";
import type { TurnLease } from "./turn-lifecycle";
import { buildTurnUsage, finishListenerTurn } from "./turn-terminal";
import type { ConversationRuntime, IncomingMessage } from "./types";

type OriginCarrying = Pick<
  IncomingMessage,
  "mcpOriginatorSuperRunId" | "mcpOriginatorTokenPresent"
>;

export function applyTurnOriginSwap(
  parkedInput: OriginCarrying,
  consumedTurn: OriginCarrying,
  turnToolContextId: string | null,
): void {
  runDetachedListenerTask("retire_mcp_originators_on_origin_swap", () =>
    retireMcpOriginatorTokensOnOriginSwap(
      parkedInput.mcpOriginatorSuperRunId,
      consumedTurn.mcpOriginatorSuperRunId,
    ),
  );
  rebindTurnToolContextMcpOriginator(
    turnToolContextId,
    getEffectiveMcpOriginatorId(consumedTurn),
  );
}

export function createQueuedTurnConsumer(params: {
  parkedInput: IncomingMessage;
  turnToolContextId: string | null;
  runtime: ConversationRuntime;
  ownership: ReturnType<typeof createTurnDurabilityOwnership>;
  interruptedRevisionRef: { current: string | undefined };
  recoveryLineageId?: string;
  recoveryEvidenceWriter?: RecoveryEvidenceWriter;
}) {
  const lease = params.runtime.turnLifecycle.currentLease;
  return {
    allowQueuedContinuation: params.parkedInput.messages.some(
      (message) => "content" in message,
    ),
    onConsumeQueuedTurn: async (queuedTurn: IncomingMessage) => {
      const cronOccurrences = params.runtime.listener.cronOccurrences;
      if (queuedTurn.cronOccurrenceIds && cronOccurrences) {
        if (!lease) {
          cronOccurrences.release(queuedTurn.cronOccurrenceIds);
          throw new Error(
            "Cannot start a cron occurrence without a turn lease",
          );
        }
        await cronOccurrences.started(queuedTurn.cronOccurrenceIds, {
          message: queuedTurn,
          runtime: params.runtime,
          lease,
        });
        if (
          !params.runtime.turnLifecycle.isCurrent(lease) ||
          lease.signal.aborted
        ) {
          await cronOccurrences.interruptStarted(queuedTurn.cronOccurrenceIds);
          throw new Error("Cron occurrence turn lease changed");
        }
      }
      applyTurnOriginSwap(
        params.parkedInput,
        queuedTurn,
        params.turnToolContextId,
      );
      params.ownership.recordInput(queuedTurn, queuedTurn.actingUserId ?? null);
      params.interruptedRevisionRef.current =
        await checkpointTurnInputOwnership(
          params.runtime,
          params.ownership,
          params.interruptedRevisionRef.current,
          queuedTurn.actingUserId,
          params.recoveryLineageId,
          params.recoveryEvidenceWriter,
        );
    },
  };
}

export function createTurnFinalizer(params: {
  runtime: ConversationRuntime;
  turnLease: TurnLease;
  socket: ListenerTransport;
  ownership: ReturnType<typeof createTurnDurabilityOwnership>;
  turnCorrelation: TurnCorrelation;
  buffers: ReturnType<typeof createBuffers>;
  agentId: string | null;
  conversationId: string;
  getCachedAgent?: () => AgentState | null;
  terminalCommitGuard?: () => boolean;
  interruptedRevisionRef?: { current: string | undefined };
  deferInterruptedCleanup?: boolean;
  recoveryLineageId?: string;
  recoveryTerminalRevision?: string;
  recoveryAuthorityStore?: RecoveryAuthorityStore;
  mcpOriginatorSuperRunId?: string;
}) {
  const recoveryLineageId = params.recoveryLineageId;
  if (recoveryLineageId && !params.recoveryAuthorityStore) {
    throw new Error(
      "Recovered finalizer requires its recovery authority store",
    );
  }
  const recoveryAuthorityStore =
    params.recoveryAuthorityStore ?? createInterruptedTurnStore();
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
        durableInputIdentities: params.ownership.durableInputIdentities,
        expectedInterruptedRevision:
          options.expectedInterruptedRevision ??
          params.recoveryTerminalRevision ??
          params.interruptedRevisionRef?.current,
        ...(recoveryLineageId
          ? {
              persistTerminalWithoutConsumers:
                options.persistTerminalWithoutConsumers ?? true,
              expectedInterruptedAuthorityRevision:
                params.interruptedRevisionRef?.current,
              recoveryLineageId,
              readInterruptedAuthorityRevision: () =>
                recoveryAuthorityStore.readRecoverySnapshot(
                  params.runtime.agentId ?? "",
                  params.runtime.conversationId,
                  recoveryLineageId,
                )?.revisionToken,
              readInterruptedRevision: () =>
                recoveryAuthorityStore.readRecoverySnapshot(
                  params.runtime.agentId ?? "",
                  params.runtime.conversationId,
                  recoveryLineageId,
                )?.record.revision,
              recoveryAuthorityGuard: recoveryAuthorityStore,
            }
          : {}),
        ...(params.terminalCommitGuard
          ? { canCommit: params.terminalCommitGuard }
          : {}),
        ...(params.deferInterruptedCleanup && !options.forgetWork
          ? { forgetWork: () => {} }
          : {}),
        ...(options.errorNotice
          ? {
              errorNotice: {
                ...options.errorNotice,
                clientMessageIds: params.turnCorrelation.clientMessageIds,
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
            expectedInterruptedRevision: params.interruptedRevisionRef?.current,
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
  return {
    finishIfInterrupted,
    finishTurn,
    finishClaimedTurn: commitTurn,
    noteFinalization,
    get finalized() {
      return finalized;
    },
  };
}
