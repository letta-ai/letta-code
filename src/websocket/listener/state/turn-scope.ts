import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";

type Scope = { agentId: string | null; conversationId: string };
const separator = "::conversation:";

export function journalTurnScope(
  agent: string | null,
  conversation: string,
): string {
  const key = getConversationRuntimeKey(agent, conversation);
  if (
    agent === null ||
    agent === "__unknown__" ||
    key.indexOf(separator) !== key.lastIndexOf(separator)
  ) {
    return JSON.stringify([agent, conversation]);
  }
  return key;
}

export function parseJournalTurnScope(key: string): Scope | undefined {
  if (key.startsWith("[")) {
    let pair: unknown;
    try {
      pair = JSON.parse(key);
    } catch {
      return;
    }
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      (typeof pair[0] !== "string" && pair[0] !== null) ||
      typeof pair[1] !== "string"
    )
      return;
    return { agentId: pair[0], conversationId: pair[1] };
  }
  const i = key.indexOf(separator);
  if (!key.startsWith("agent:") || i < 6) return;
  const agent = key.slice(6, i);
  return {
    agentId: agent === "__unknown__" ? null : agent,
    conversationId: key.slice(i + separator.length),
  };
}

export function turnCommitTicket(state: ListenerStateStore, scope: Scope) {
  return state.scopeTicket(
    getConversationRuntimeKey(scope.agentId, scope.conversationId),
    journalTurnScope(scope.agentId, scope.conversationId),
  );
}

export function pendingTurnCommit(
  state: ListenerStateStore | undefined,
  scope: Scope,
) {
  return state?.pendingDurability(
    getConversationRuntimeKey(scope.agentId, scope.conversationId),
    journalTurnScope(scope.agentId, scope.conversationId),
  );
}
