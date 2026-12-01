import type { Backend } from "@/backend";
import { ConversationBusyError } from "@/backend/conversation-busy";
import { forgetConversationSubscriptions } from "./connection";
import {
  conversationHasWork,
  getActiveRuntime,
  removeConversationRuntime,
  reserveConversationDeletion,
} from "./runtime";

export async function deleteConversationFromListener(
  backend: Pick<Backend, "deleteConversation">,
  id: string,
  listener = getActiveRuntime(),
): Promise<void> {
  if (id === "default")
    throw new Error("Cannot delete the default conversation");
  if (!backend.deleteConversation)
    throw new Error("This backend does not support conversation deletion");
  const release = reserveConversationDeletion(id);
  try {
    const runtimes = [
      ...(listener?.conversationRuntimes.values() ?? []),
    ].filter((runtime) => runtime.conversationId === id);
    if (runtimes.some(conversationHasWork))
      throw new ConversationBusyError("Conversation has pending work");
    await backend.deleteConversation(id);
    for (const runtime of runtimes) removeConversationRuntime(runtime);
    if (listener) forgetConversationSubscriptions(listener, id);
  } finally {
    release();
  }
}

export async function deleteEphemeralConversation(
  backend: Pick<Backend, "deleteConversation">,
  id: string,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      return await deleteConversationFromListener(backend, id);
    } catch (error) {
      if (!(error instanceof ConversationBusyError) || Date.now() >= deadline)
        throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, 100).unref());
    }
  }
}
