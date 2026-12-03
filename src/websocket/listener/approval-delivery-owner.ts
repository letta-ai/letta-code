import { getSubscribedListenerConnections } from "./connection";
import { getOutboundQueueStats } from "./outbound-wire";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { ConversationRuntime } from "./types";

export function createApprovalDeliveryOwner(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  originConnectionId: string | undefined,
  originConnectionCanResume: boolean,
  processOwnedTurn: boolean,
) {
  const listener = runtime.listener;
  const getSubscribedDeliveryOwnerId = (): string | null => {
    const subscribers = getSubscribedListenerConnections(listener, {
      agent_id: runtime.agentId,
      conversation_id: runtime.conversationId,
    }).filter(
      (connection) =>
        !getOutboundQueueStats(connection.streamWriter ?? connection.writer)
          .killed,
    );
    const preferred = runtime.activeConnectionId ?? originConnectionId;
    if (preferred && subscribers.some(({ id }) => id === preferred)) {
      return preferred;
    }
    if (preferred && listener.connections.has(preferred)) return null;
    const replacementId = subscribers[0]?.id ?? null;
    if (replacementId && !originConnectionCanResume) {
      runtime.activeConnectionId = replacementId;
    }
    return replacementId;
  };
  const canRunOffline = () =>
    processOwnedTurn &&
    (!originConnectionId ||
      (!listener.connections.has(
        runtime.activeConnectionId ?? originConnectionId,
      ) &&
        getSubscribedDeliveryOwnerId() === null));
  const isDeliveryReady = (): boolean =>
    canRunOffline() ||
    getSubscribedDeliveryOwnerId() !== null ||
    (!runtime.activeConnectionId &&
      !originConnectionId &&
      isListenerTransportOpen(socket));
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
    return getSubscribedDeliveryOwnerId();
  };
  return { isDeliveryReady, getDeliveryOwnerId, canRunOffline };
}
