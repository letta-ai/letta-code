import type { Backend } from "@/backend";
import { ConversationBusyError } from "@/backend/conversation-busy";
import {
  backgroundProcesses,
  backgroundTasks,
} from "@/tools/impl/process_manager";
import { rejectPendingApprovalResolvers } from "./approval";
import { forgetConversationSubscriptions } from "./connection";
import {
  clearConversationRuntimeState,
  conversationHasRecoveryWork,
  conversationHasWork,
  getActiveRuntime,
  recordConversationDeletion,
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
    const runtimes = () =>
      [...(listener?.conversationRuntimes.values() ?? [])].filter(
        (runtime) => runtime.conversationId === id,
      );
    const initialRuntimes = runtimes();
    if (
      (listener && conversationHasRecoveryWork(listener, id)) ||
      initialRuntimes.some(conversationHasWork) ||
      [...backgroundProcesses.values(), ...backgroundTasks.values()].some(
        (work) =>
          work.status === "running" && work.runtimeScope?.conversationId === id,
      )
    )
      throw new ConversationBusyError("Conversation has pending work");
    await backend.deleteConversation(id);
    if (listener) {
      recordConversationDeletion(listener, id);
      forgetConversationSubscriptions(listener, id);
    }
    const remainingRuntimes = runtimes();
    for (const runtime of [...initialRuntimes, ...remainingRuntimes]) {
      runtime.conversationDeleted = true;
    }
    for (const runtime of remainingRuntimes) {
      if (runtime.pendingApprovalResolvers.size)
        rejectPendingApprovalResolvers(runtime, "Conversation was deleted");
      clearConversationRuntimeState(runtime);
      runtime.queueRuntime?.clear("cancelled");
      runtime.queuedMessagesByItemId.clear();
      removeConversationRuntime(runtime);
    }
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
