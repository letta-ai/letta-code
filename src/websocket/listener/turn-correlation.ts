import { getInboundClientMessageIds } from "./inbound-queue";
import { getConversationRuntimeKey } from "./runtime";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
} from "./types";

const MAX_CLIENT_MESSAGE_IDS_PER_RUN = 32;
const MAX_RECENT_RUN_CORRELATIONS = 32;
const MAX_RECENT_CONVERSATIONS = 256;

function takeDequeuedClientMessageIds(
  runtime: ConversationRuntime,
  batchId: string,
): string[] {
  const clientMessageIds =
    runtime.dequeuedClientMessageIdsByBatchId.get(batchId) ?? [];
  runtime.dequeuedClientMessageIdsByBatchId.delete(batchId);
  return clientMessageIds;
}

export interface TurnCorrelation {
  resolveClientMessageIds: () => string[];
  appendDequeuedBatch: (batchId: string) => void;
  observeRun: (runId: string) => void;
}

export function buildTurnCorrelationSnapshot(
  listener: ListenerRuntime,
  agentId: string | null,
  conversationId: string | null,
): { client_message_ids_by_run_id?: Record<string, string[]> } {
  const correlations = listener.clientMessageIdsByRunIdByConversation?.get(
    getConversationRuntimeKey(agentId, conversationId),
  );
  return correlations && correlations.size > 0
    ? { client_message_ids_by_run_id: Object.fromEntries(correlations) }
    : {};
}

function clientMessageIdResolver(ids: Set<string>): () => string[] {
  return () => [...ids];
}

export function createTurnCorrelation(
  runtime: ConversationRuntime,
  message: IncomingMessage,
  batchId: string,
): TurnCorrelation {
  const clientMessageIds = new Set([
    ...getInboundClientMessageIds(message),
    ...(message.durableInputIdentities ?? []).flatMap((identity) =>
      identity.domain === "input" ? [identity.id] : [],
    ),
    ...takeDequeuedClientMessageIds(runtime, batchId),
  ]);
  let correlationsByConversation =
    runtime.listener.clientMessageIdsByRunIdByConversation;
  if (!correlationsByConversation) {
    correlationsByConversation = new Map();
    runtime.listener.clientMessageIdsByRunIdByConversation =
      correlationsByConversation;
  }
  let correlations = correlationsByConversation.get(runtime.key);
  if (!correlations) {
    correlations = new Map();
    correlationsByConversation.set(runtime.key, correlations);
    while (correlationsByConversation.size > MAX_RECENT_CONVERSATIONS) {
      let oldestEvictedRuntimeKey: string | undefined;
      for (const key of correlationsByConversation.keys()) {
        if (
          key !== runtime.key &&
          !runtime.listener.conversationRuntimes.has(key)
        ) {
          oldestEvictedRuntimeKey = key;
          break;
        }
      }
      if (!oldestEvictedRuntimeKey) break;
      correlationsByConversation.delete(oldestEvictedRuntimeKey);
    }
  }
  return {
    resolveClientMessageIds: clientMessageIdResolver(clientMessageIds),
    appendDequeuedBatch(nextBatchId) {
      for (const clientMessageId of takeDequeuedClientMessageIds(
        runtime,
        nextBatchId,
      )) {
        clientMessageIds.add(clientMessageId);
      }
    },
    observeRun(runId) {
      // Publish current input anchors as well as ancestor send identities.
      // Keep these out of clientMessageIds: background work must inherit send
      // lineage, not the notification that happened to trigger this turn.
      const currentInputOtids = message.messages.flatMap((payload) =>
        "content" in payload && typeof payload.otid === "string" && payload.otid
          ? [payload.otid]
          : [],
      );
      if (clientMessageIds.size === 0 && currentInputOtids.length === 0) return;
      const merged = new Set([
        ...(correlations.get(runId) ?? []),
        ...clientMessageIds,
        ...currentInputOtids,
      ]);
      correlations.delete(runId);
      correlations.set(
        runId,
        [...merged].slice(-MAX_CLIENT_MESSAGE_IDS_PER_RUN),
      );
      while (correlations.size > MAX_RECENT_RUN_CORRELATIONS) {
        const oldestRunId = correlations.keys().next().value;
        if (!oldestRunId) break;
        correlations.delete(oldestRunId);
      }
    },
  };
}
