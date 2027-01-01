import { getConversationRuntimeKey } from "./scope";
import type { ListenerTransport } from "./transport";
import { acknowledgeTurnFinished } from "./turn-finished-replay";
import type { ListenerRuntime } from "./types";

export function handleTurnFinishedAck(
  runtime: ListenerRuntime,
  socket: ListenerTransport,
  connectionId: string,
  parsed: {
    runtime: { agent_id: string | null; conversation_id: string };
    idempotency_key: string;
    consumer_id: string;
  },
): void {
  if (runtime.connections.get(connectionId)?.writer !== socket) return;
  acknowledgeTurnFinished(
    runtime,
    connectionId,
    getConversationRuntimeKey(
      parsed.runtime.agent_id,
      parsed.runtime.conversation_id,
    ),
    parsed.idempotency_key,
    parsed.consumer_id,
  );
}
