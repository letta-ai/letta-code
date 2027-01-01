import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import { toBidirectionalQueuedInput } from "@/headless-message-content";
import {
  mergeQueuedProgress,
  type QueuedMessage,
  supersededProgressIndex,
} from "@/utils/message-queue-bridge";

export function serializeQueuedMessageAsUserLine(
  message: QueuedMessage,
): string {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content: message.content ?? message.text },
    _queuedKind: message.kind,
  });
}

export function parseUserLine(raw: string) {
  if (!raw.trim()) return null;
  try {
    const parsed: {
      type?: string;
      message?: { content?: MessageCreate["content"] };
      _queuedKind?: QueuedMessage["kind"];
    } = JSON.parse(raw);
    if (parsed.type !== "user" || parsed.message?.content === undefined)
      return null;
    return toBidirectionalQueuedInput(
      parsed.message.content,
      parsed._queuedKind,
    );
  } catch {
    return null;
  }
}

export function enqueueMessageLine(
  lines: string[],
  message: QueuedMessage,
  deliver: (line: string) => boolean,
) {
  let line = serializeQueuedMessageAsUserLine(message);
  if (deliver(line)) return;
  if (message.kind === "task_notification") {
    const pending = lines.map((raw) =>
      raw.includes("<status>running</status>") ? parseUserLine(raw) : null,
    );
    const index = supersededProgressIndex(pending, {
      kind: message.kind,
      text: message.text,
    });
    const previous = pending[index];
    if (previous) {
      lines.splice(index, 1);
      line = serializeQueuedMessageAsUserLine(
        mergeQueuedProgress(previous, message),
      );
    }
  }
  lines.push(line);
}
