import { randomUUID } from "node:crypto";

import { TO_SUBSCRIBERS, toListenerConnection } from "./connection";
import { emitProtocolV2Message } from "./protocol-outbound";
import { getConversationRuntimeKey } from "./scope";
import type { ListenerTransport } from "./transport";
import type {
  ConversationRuntime,
  ListenerRuntime,
  PendingTurnTerminal,
  ReplayableTurnFinished,
} from "./types";

const maxPending = 4096;
function isEligibleOwner(
  runtime: ConversationRuntime,
  terminal: PendingTurnTerminal,
  connectionId: string,
): boolean {
  const connection = runtime.listener.connections.get(connectionId);
  if (!connection?.initialized) return false;
  const runtimeKey = getConversationRuntimeKey(
    runtime.agentId,
    runtime.conversationId,
  );
  if (!connection.subscriptions.has(runtimeKey)) return false;
  if (terminal.owner.connectionId === connectionId) return true;
  if (
    terminal.owner.lineageId &&
    connection.startupOwner.lineageId === terminal.owner.lineageId
  ) {
    return true;
  }
  return false;
}

function deliver(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  connectionId: string,
  id: string,
  terminal: PendingTurnTerminal,
) {
  if (!isEligibleOwner(runtime, terminal, connectionId)) return;
  const connection = runtime.listener.connections.get(connectionId);
  if (!connection || terminal.inFlight === connection.cancellation.signal)
    return;
  terminal.inFlight = connection.cancellation.signal;
  const delivery = emitProtocolV2Message(
    socket,
    runtime,
    terminal.message,
    { agent_id: runtime.agentId, conversation_id: runtime.conversationId },
    toListenerConnection(connectionId),
    true,
    {
      idempotencyKey: id,
      claim: () => {
        if (
          !connection ||
          connection.cancellation.signal.aborted ||
          runtime.listener.connections.get(connectionId) !== connection ||
          runtime.listener.pendingTurnTerminals.get(id) !== terminal ||
          !isEligibleOwner(runtime, terminal, connectionId)
        )
          return false;
        terminal.deliveredTo = connection.cancellation.signal;
        return true;
      },
    },
  );
  void Promise.all(delivery.receipts.map((r) => r.settlement)).finally(() => {
    if (terminal.inFlight === connection.cancellation.signal)
      delete terminal.inFlight;
  });
}
export function emitTurnFinished(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  message: ReplayableTurnFinished,
) {
  const connectionId = runtime.activeConnectionId;
  const connection = connectionId
    ? runtime.listener.connections.get(connectionId)
    : undefined;
  if (
    !connectionId ||
    !message.terminal_consumer_ids?.length ||
    runtime.agentId === null ||
    connection?.options.connectionIdCanResume === false
  ) {
    emitProtocolV2Message(
      socket,
      runtime,
      message,
      { agent_id: runtime.agentId, conversation_id: runtime.conversationId },
      TO_SUBSCRIBERS,
      true,
    );
    return;
  }
  const pending = runtime.listener.pendingTurnTerminals;
  if (pending.size >= maxPending)
    pending.delete(pending.keys().next().value as string);
  const terminal: PendingTurnTerminal = {
    message,
    scope: runtime.key,
    owner: {
      connectionId,
      lineageId: connection?.startupOwner.lineageId,
    },
    pending: new Set(message.terminal_consumer_ids),
  };
  const id = randomUUID();
  pending.set(id, terminal);
  deliver(socket, runtime, connectionId, id, terminal);
}
export function replayPendingTurnFinishedToConnection(
  socket: ListenerTransport,
  runtime: ConversationRuntime,
  connectionId: string,
) {
  for (const [id, terminal] of runtime.listener.pendingTurnTerminals) {
    if (terminal.scope === runtime.key)
      deliver(socket, runtime, connectionId, id, terminal);
  }
}
export function acknowledgeTurnFinished(
  listener: ListenerRuntime,
  connectionId: string,
  scope: string,
  id: string,
  consumerId: string,
) {
  const pending = listener.pendingTurnTerminals;
  const terminal = pending.get(id);
  if (
    !terminal ||
    terminal.scope !== scope ||
    !terminal.deliveredTo ||
    terminal.deliveredTo.aborted ||
    terminal.deliveredTo !==
      listener.connections.get(connectionId)?.cancellation.signal
  )
    return;
  if (terminal.pending.delete(consumerId) && !terminal.pending.size)
    pending.delete(id);
}
