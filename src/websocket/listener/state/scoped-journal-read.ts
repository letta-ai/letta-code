import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import {
  journalTurnScope,
  pendingTurnCommit,
} from "@/websocket/listener/state/turn-scope";
import type { ListenerRuntime } from "@/websocket/listener/types";

export function prepareScopeRead(
  listener: ListenerRuntime,
  scope: { agentId: string | null; conversationId: string },
  materialize = false,
): Promise<void> | undefined {
  const state = listener.acceptedInputDispositionLedger?.journal?.store;
  if (!state) return;
  const durable = pendingTurnCommit(state, scope);
  if (!materialize) return durable;
  const materialized = journalTurns(state).materialize(
    journalTurnScope(scope.agentId, scope.conversationId),
  );
  if (durable && materialized)
    return Promise.all([durable, materialized]).then(() => {});
  return durable ?? materialized;
}
