import type { ListenerRuntime } from "./types";

export function isConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string | null | undefined,
): boolean {
  return getPendingConversationDelete(listener, conversationId) !== undefined;
}

export function getPendingConversationDelete(
  listener: ListenerRuntime,
  conversationId: string | null | undefined,
): Promise<void> | undefined {
  if (!conversationId) return undefined;
  return listener.pendingConversationDeletes?.get(conversationId);
}

export function markConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string,
  deletion: Promise<void>,
): void {
  listener.pendingConversationDeletes ??= new Map();
  listener.pendingConversationDeletes.set(conversationId, deletion);
}

export function releaseConversationDeletePending(
  listener: ListenerRuntime,
  conversationId: string,
  deletion: Promise<void>,
): void {
  if (listener.pendingConversationDeletes?.get(conversationId) === deletion) {
    listener.pendingConversationDeletes.delete(conversationId);
  }
}
