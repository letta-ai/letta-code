import type { RuntimeScope } from "@/types/protocol_v2";
import type { ConversationRuntime, ListenerRuntime } from "./types";

function getOnlyConversationRuntime(
  runtime: ListenerRuntime | null,
): ConversationRuntime | null {
  if (!runtime || runtime.conversationRuntimes.size !== 1) {
    return null;
  }
  return runtime.conversationRuntimes.values().next().value ?? null;
}

export function normalizeCwdAgentId(agentId?: string | null): string | null {
  return agentId && agentId.length > 0 ? agentId : null;
}

export function normalizeConversationId(
  conversationId?: string | null,
): string {
  return conversationId && conversationId.length > 0
    ? conversationId
    : "default";
}

export function resolveScopedAgentId(
  runtime: ListenerRuntime | null,
  params?: {
    agent_id?: string | null;
  },
): string | null {
  if (!runtime) {
    return normalizeCwdAgentId(params?.agent_id) ?? null;
  }
  if (params && "agent_id" in params) {
    return normalizeCwdAgentId(params.agent_id);
  }
  return getOnlyConversationRuntime(runtime)?.agentId ?? null;
}

export function resolveScopedConversationId(
  runtime: ListenerRuntime | null,
  params?: {
    conversation_id?: string | null;
  },
): string {
  if (!runtime) {
    return normalizeConversationId(params?.conversation_id);
  }
  if (params?.conversation_id) {
    return normalizeConversationId(params.conversation_id);
  }
  return (
    getOnlyConversationRuntime(runtime)?.conversationId ??
    normalizeConversationId(params?.conversation_id)
  );
}

export function resolveRuntimeScope(
  runtime: ListenerRuntime | null,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): RuntimeScope<string | null> | null {
  const resolvedAgentId = resolveScopedAgentId(runtime, params);
  const resolvedConversationId = resolveScopedConversationId(runtime, params);
  if (!resolvedAgentId && resolvedConversationId === "default") {
    const key = getConversationRuntimeKey(null, resolvedConversationId);
    if (
      params?.agent_id !== null ||
      !runtime?.connectionIdsByRuntimeKey.has(key)
    )
      return null;
  }
  return {
    agent_id: resolvedAgentId,
    conversation_id: resolvedConversationId,
  };
}
export function getConversationRuntimeKey(
  agentId?: string | null,
  conversationId?: string | null,
): string {
  const normalizedConversationId = normalizeConversationId(conversationId);
  const normalizedAgentId = normalizeCwdAgentId(agentId);
  return `agent:${normalizedAgentId ?? "__unknown__"}::conversation:${normalizedConversationId}`;
}

export type RuntimeCarrier = ListenerRuntime | ConversationRuntime | null;
export type PartialRuntimeScope = {
  agent_id?: string | null;
  conversation_id?: string | null;
};

export function getListenerRuntime(
  runtime: RuntimeCarrier,
): ListenerRuntime | null {
  if (!runtime) return null;
  return "listener" in runtime ? runtime.listener : runtime;
}

export function getScopeForRuntime(
  runtime: RuntimeCarrier,
  scope?: PartialRuntimeScope,
): PartialRuntimeScope {
  if (runtime && "listener" in runtime) {
    return {
      agent_id: scope && "agent_id" in scope ? scope.agent_id : runtime.agentId,
      conversation_id: scope?.conversation_id ?? runtime.conversationId,
    };
  }
  return scope ?? {};
}
