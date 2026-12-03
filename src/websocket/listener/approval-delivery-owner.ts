import { getSubscribedListenerConnections } from "./connection";
import {
  awaitOrderedOutboundDeliveries,
  type OutboundMessageDelivery,
} from "./outbound-delivery";
import { getOutboundQueueStats, OUTBOUND_QUEUE_LIMITS } from "./outbound-wire";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { ConversationRuntime } from "./types";

export function bindTurnDeliveryOwner(
  runtime: ConversationRuntime,
  connectionId?: string,
): boolean {
  if (!connectionId) return false;
  runtime.activeConnectionId = connectionId;
  return (
    runtime.listener.connections.get(connectionId)?.options
      .connectionIdCanResume !== false
  );
}

export function createApprovalDeliveryOwner(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  shouldInterrupt: () => boolean,
  originConnectionId?: string,
  originConnectionCanResume?: boolean,
) {
  const listener = runtime.listener;
  const getScopedSubscribers = () =>
    getSubscribedListenerConnections(listener, {
      agent_id: runtime.agentId,
      conversation_id: runtime.conversationId,
    });
  const isDeliveryReady = (): boolean => {
    const subscribers = getScopedSubscribers();
    const preferred = runtime.activeConnectionId ?? originConnectionId;
    if (!preferred)
      return subscribers.length > 0 || isListenerTransportOpen(socket);
    if (listener.connections.has(preferred))
      return subscribers.some(({ id }) => id === preferred);
    return subscribers.length > 0 && getDeliveryOwnerId() !== null;
  };
  const getDeliveryOwnerId = (): string | null => {
    if (
      listener.connections.size === 0 &&
      isListenerTransportOpen(socket) &&
      !getOutboundQueueStats(socket).killed
    ) {
      return listener.connectionId ?? "legacy";
    }
    if (
      originConnectionId &&
      (!runtime.activeConnectionId ||
        runtime.activeConnectionId === originConnectionId)
    ) {
      const directOrigin = listener.connections.get(originConnectionId);
      const directOriginTransport =
        directOrigin?.streamWriter ?? directOrigin?.writer;
      if (
        directOrigin?.initialized &&
        directOriginTransport &&
        isListenerTransportOpen(directOriginTransport) &&
        !getOutboundQueueStats(directOriginTransport).killed
      ) {
        return originConnectionId;
      }
    }
    const scopedSubscribers = getScopedSubscribers().filter(
      (connection) =>
        !getOutboundQueueStats(connection.streamWriter ?? connection.writer)
          .killed,
    );
    const preferred = runtime.activeConnectionId ?? originConnectionId;
    if (preferred && scopedSubscribers.some(({ id }) => id === preferred))
      return preferred;
    const original =
      originConnectionId && listener.connections.has(originConnectionId);
    if (originConnectionCanResume && original) return null;
    const replacementId = scopedSubscribers[0]?.id ?? null;
    if (replacementId && originConnectionCanResume === false) {
      runtime.activeConnectionId = replacementId;
    }
    return replacementId;
  };
  const awaitTerminalDeliveries = async (
    deliveries: OutboundMessageDelivery[],
  ): Promise<"sent" | "interrupted"> => {
    runtime.pendingTerminalDeliveryCount += 1;
    try {
      return await awaitOrderedOutboundDeliveries({
        deliveries,
        getOwnerId: getDeliveryOwnerId,
        getGeneration: (id) => runtime.listener.connections.get(id),
        shouldInterrupt,
        ...(originConnectionCanResume === false
          ? { ownerWaitTimeoutMs: OUTBOUND_QUEUE_LIMITS.MAX_BACKPRESSURE_MS }
          : {}),
        receiptMatchesOwner: (receipt, ownerId) =>
          receipt.connectionId === ownerId ||
          (runtime.listener.connections.size === 0 &&
            receipt.connectionId === null &&
            ownerId === (runtime.listener.connectionId ?? "legacy")),
      });
    } finally {
      runtime.pendingTerminalDeliveryCount = Math.max(
        0,
        runtime.pendingTerminalDeliveryCount - 1,
      );
    }
  };
  return { isDeliveryReady, awaitTerminalDeliveries };
}
