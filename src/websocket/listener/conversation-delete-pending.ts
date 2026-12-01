import type { ListenerRuntime } from "./types";

export function isConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string | null | undefined,
): boolean {
  if (!conversationId) return false;
  return listener.pendingConversationDeletes?.has(conversationId) ?? false;
}

export function markConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string,
): void {
  listener.pendingConversationDeletes ??= new Set();
  listener.pendingConversationDeletes.add(conversationId);
}

export function releaseConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string,
): void {
  listener.pendingConversationDeletes?.delete(conversationId);
}
