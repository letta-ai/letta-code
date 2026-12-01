import type { Backend } from "@/backend";
import { ConversationBusyError } from "@/backend/conversation-busy-error";
import { rejectPendingApprovalResolvers } from "./approval";
import { unsubscribeListenerConnection } from "./connection";
import {
  getPendingConversationDelete,
  markConversationDeletePending,
  releaseConversationDeletePending,
} from "./conversation-delete-pending";
import {
  clearConversationRuntimeState,
  conversationRuntimeHasPendingWork,
  getActiveRuntime,
  isRuntimeKeyForConversation,
  removeConversationRuntime,
} from "./runtime";
import type { ConversationRuntime, ListenerRuntime } from "./types";

const BUSY_RETRY_INTERVAL_MS = 100;
export const EPHEMERAL_CONVERSATION_DELETE_WAIT_MS = 60_000;

export interface DeleteConversationFromListenerOptions {
  listener?: ListenerRuntime | null;
  waitForIdleMs?: number;
}

export async function deleteConversationFromListener(
  backend: Backend,
  conversationId: string,
  options: DeleteConversationFromListenerOptions = {},
): Promise<void> {
  const deadline = Date.now() + (options.waitForIdleMs ?? 0);
  for (;;) {
    try {
      await deleteIdleConversation(
        backend,
        conversationId,
        options.listener ?? getActiveRuntime(),
      );
      return;
    } catch (error) {
      if (!(error instanceof ConversationBusyError) || Date.now() >= deadline) {
        throw error;
      }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, BUSY_RETRY_INTERVAL_MS);
      (timer as { unref?: () => void }).unref?.();
    });
  }
}

async function deleteIdleConversation(
  backend: Backend,
  conversationId: string,
  listener: ListenerRuntime | null,
): Promise<void> {
  const deleteConversation = backend.deleteConversation?.bind(backend);
  if (!deleteConversation) {
    throw new Error("Deleting conversations is not supported by this backend");
  }
  if (!listener) {
    await deleteConversation(conversationId);
    return;
  }
  const inFlight = getPendingConversationDelete(listener, conversationId);
  if (inFlight) {
    await inFlight;
    return;
  }
  if (
    conversationRuntimes(listener, conversationId).some(
      conversationRuntimeHasPendingWork,
    )
  ) {
    throw new ConversationBusyError(
      `Conversation ${conversationId} is busy in this listener; wait for it to go idle before deleting it`,
    );
  }
  const deletion = deleteThenDiscard(
    deleteConversation,
    listener,
    conversationId,
  );
  markConversationDeletePending(listener, conversationId, deletion);
  try {
    await deletion;
  } finally {
    releaseConversationDeletePending(listener, conversationId, deletion);
  }
}

async function deleteThenDiscard(
  deleteConversation: (conversationId: string) => Promise<unknown>,
  listener: ListenerRuntime,
  conversationId: string,
): Promise<void> {
  await deleteConversation(conversationId);
  unsubscribeConversation(listener, conversationId);
  for (const runtime of conversationRuntimes(listener, conversationId)) {
    if (conversationRuntimeHasPendingWork(runtime)) {
      rejectPendingApprovalResolvers(
        runtime,
        `Conversation ${conversationId} was deleted`,
      );
      clearConversationRuntimeState(runtime);
      runtime.queuedMessagesByItemId.clear();
      runtime.queueRuntime?.clear("cancelled");
    }
    removeConversationRuntime(runtime);
  }
}

function conversationRuntimes(
  listener: ListenerRuntime,
  conversationId: string,
): ConversationRuntime[] {
  return [...listener.conversationRuntimes.values()].filter(
    (runtime) => runtime.conversationId === conversationId,
  );
}

function unsubscribeConversation(
  listener: ListenerRuntime,
  conversationId: string,
): void {
  for (const [runtimeKey, connectionIds] of [
    ...listener.connectionIdsByRuntimeKey,
  ]) {
    if (!isRuntimeKeyForConversation(runtimeKey, conversationId)) continue;
    for (const connectionId of [...connectionIds]) {
      unsubscribeListenerConnection(listener, connectionId, runtimeKey);
    }
    listener.connectionIdsByRuntimeKey.delete(runtimeKey);
  }
}
