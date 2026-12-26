import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ApprovalResult } from "@/agent/approval-execution";
import { retireMcpOriginatorTokensOnOriginSwap } from "@/agent/mcp-originator-tokens";
import { rebindTurnToolContextMcpOriginator } from "@/tools/execution-context-mcp-originator";
import { runDetachedListenerTask } from "@/websocket/listener/listener-task";
import { inputOtids } from "@/websocket/listener/state/turn-input-header";
import { pendingTurnCommit } from "@/websocket/listener/state/turn-scope";
import type { TurnLease } from "@/websocket/listener/turn-lifecycle";
import {
  createInterruptedTurnStore,
  type recordListenerWork,
  recordListenerWorkRetriably,
} from "./interrupted-turn-record";
import { getEffectiveMcpOriginatorId } from "./mcp-originator-scope";
import { invalidateSecretsForInput } from "./secrets-sync";
import type {
  ConversationRuntime,
  IncomingMessage,
  InputIdentity,
} from "./types";

type OwnershipEvidenceWriter = (
  ...args: Parameters<typeof recordListenerWork>
) => unknown;

export type TurnContinuationMetadata = {
  lastExecutionResults: ApprovalResult[] | null;
  lastExecutingToolCallIds: string[];
  lastNeedsUserInputToolCallIds: string[];
};

export async function checkpointTurnInputOwnership(
  runtime: ConversationRuntime,
  ownership: ReturnType<typeof createTurnDurabilityOwnership>,
  expectedRevision?: string,
  actingUserId?: string,
  recoveryLineageId?: string,
  recoveryEvidenceWriter?: OwnershipEvidenceWriter,
): Promise<string | undefined> {
  const update = {
    durableInputIdentities: [...ownership.durableInputIdentities],
    terminalConsumerIds: [...ownership.terminalConsumerIds],
    actingUserId,
  };
  if (recoveryEvidenceWriter) {
    const revision = await recoveryEvidenceWriter(
      runtime,
      update,
      "run_observed",
      expectedRevision,
      recoveryLineageId,
    );
    return typeof revision === "string" ? revision : undefined;
  }
  return recordListenerWorkRetriably(
    runtime,
    update,
    "run_observed",
    expectedRevision,
    recoveryLineageId,
  );
}

export function createTurnDurabilityOwnership() {
  const resultsByToolCallId = new Map<string, ApprovalResult>();
  const executingToolCallIds = new Set<string>();
  const needsUserInputToolCallIds = new Set<string>();
  const durableInputIdentities = new Map<string, InputIdentity>();
  let actingUserId: string | null | undefined;
  const terminalConsumerIds = new Set<string>();
  return {
    terminalTurnId: `turn-${randomUUID()}`,
    recordInput(
      input: Pick<
        IncomingMessage,
        | "durableInputIdentities"
        | "terminalConsumerIds"
        | "actingUserId"
        | "suppressActingUserFallback"
      >,
      inputActor: string | null | undefined = input.suppressActingUserFallback
        ? null
        : input.actingUserId,
    ): void {
      actingUserId = inputActor;
      for (const identity of input.durableInputIdentities ?? []) {
        durableInputIdentities.set(
          `${identity.domain}\0${identity.id}`,
          identity,
        );
      }
      for (const consumerId of input.terminalConsumerIds ?? []) {
        terminalConsumerIds.add(consumerId);
      }
    },
    get actingUserId() {
      return actingUserId;
    },
    get durableInputIdentities(): InputIdentity[] {
      return [...durableInputIdentities.values()];
    },
    get terminalConsumerIds(): string[] {
      return [...terminalConsumerIds];
    },
    record(
      metadata: TurnContinuationMetadata & {
        lastApprovalContinuationAccepted?: boolean;
      },
    ): TurnContinuationMetadata {
      if (metadata.lastApprovalContinuationAccepted) {
        resultsByToolCallId.clear();
        executingToolCallIds.clear();
        needsUserInputToolCallIds.clear();
        return {
          lastExecutionResults: null,
          lastExecutingToolCallIds: [],
          lastNeedsUserInputToolCallIds: [],
        };
      }
      for (const result of metadata.lastExecutionResults ?? []) {
        resultsByToolCallId.set(result.tool_call_id, result);
        executingToolCallIds.delete(result.tool_call_id);
        needsUserInputToolCallIds.delete(result.tool_call_id);
      }
      for (const toolCallId of metadata.lastExecutingToolCallIds) {
        if (!resultsByToolCallId.has(toolCallId)) {
          executingToolCallIds.add(toolCallId);
        }
      }
      for (const toolCallId of metadata.lastNeedsUserInputToolCallIds) {
        if (!resultsByToolCallId.has(toolCallId)) {
          needsUserInputToolCallIds.add(toolCallId);
        }
      }
      return {
        lastExecutionResults: resultsByToolCallId.size
          ? [...resultsByToolCallId.values()]
          : null,
        lastExecutingToolCallIds: [...executingToolCallIds],
        lastNeedsUserInputToolCallIds: [...needsUserInputToolCallIds],
      };
    },
  };
}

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
  recoveryEvidenceWriter?: OwnershipEvidenceWriter;
}) {
  const lease = params.runtime.turnLifecycle.currentLease;
  return {
    parkedOriginator: params.parkedInput.mcpOriginatorSuperRunId ?? null,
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
      invalidateSecretsForInput(
        params.runtime.listener,
        params.runtime.agentId ?? params.runtime.conversationId,
        queuedTurn.messages,
      );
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

export async function commitFirstSend(
  runtime: ConversationRuntime,
  lease: TurnLease,
  messages: IncomingMessage["messages"],
  ownership: ReturnType<typeof createTurnDurabilityOwnership>,
  revision: { current: string | undefined },
  recoveryLineageId?: string,
  guard?: () => boolean,
): Promise<boolean> {
  const state = runtime.listener.acceptedInputDispositionLedger.journal?.store;
  if (!state) return true;
  const current = () =>
    runtime.turnLifecycle.isCurrent(lease) &&
    !lease.signal.aborted &&
    !runtime.listener.intentionallyClosed &&
    guard?.() !== false;
  if (!current()) return false;
  const prior = runtime.agentId
    ? createInterruptedTurnStore().read(runtime.agentId, runtime.conversationId)
    : null;
  const otids = inputOtids(messages);
  const update = {
    firstSendOtids: otids,
    requestOtid: otids[0] ?? prior?.requestOtid ?? randomUUID(),
    durableInputIdentities: ownership.durableInputIdentities,
    terminalConsumerIds: ownership.terminalConsumerIds,
    actingUserId: ownership.actingUserId ?? undefined,
  };
  if (
    !recoveryLineageId &&
    (!prior ||
      prior.recoveryClaimCompletion ||
      prior.requestOtid !== update.requestOtid ||
      prior.actingUserId !== update.actingUserId ||
      !isDeepStrictEqual(prior.firstSendOtids, otids) ||
      !isDeepStrictEqual(
        prior.durableInputIdentities,
        update.durableInputIdentities,
      ) ||
      !isDeepStrictEqual(prior.terminalConsumerIds, update.terminalConsumerIds))
  ) {
    revision.current = await recordListenerWorkRetriably(
      runtime,
      update,
      "run_observed",
      revision.current,
      undefined,
      { shouldContinue: current },
    );
  } else {
    if (!recoveryLineageId && prior) revision.current = prior.revision;
    const gate = pendingTurnCommit(state, runtime);
    if (gate) await gate;
  }
  state.assertReadable();
  return current();
}
