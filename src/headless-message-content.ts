import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { QueuedTurnInput } from "@/queue/turn-queue-runtime";
import type { QueuedMessage } from "@/utils/message-queue-bridge";
export function contentToTaskNotificationText(
  content: MessageCreate["content"],
): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .flatMap((part) =>
      part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("");
}

export function toBidirectionalQueuedInput(
  content: MessageCreate["content"],
  queuedKind?: QueuedMessage["kind"],
): QueuedTurnInput<MessageCreate["content"]> {
  if (queuedKind === "task_notification") {
    return {
      kind: "task_notification",
      text: contentToTaskNotificationText(content),
      content,
    };
  }

  return {
    kind: "user",
    content,
  };
}
