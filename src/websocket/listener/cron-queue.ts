import type { QueueItem } from "@/queue/queue-runtime";
import type { ConversationRuntime } from "./types";

export function releaseCronQueueItem(
  runtime: ConversationRuntime,
  item: QueueItem,
): void {
  if (item.kind === "cron_prompt" && item.cronOccurrenceId)
    runtime.listener.cronOccurrences?.release([item.cronOccurrenceId]);
}

export function cancelCronQueueItems(
  runtime: ConversationRuntime,
  items: readonly QueueItem[],
): Promise<void> | undefined {
  const ids = items.flatMap((item) =>
    item.kind === "cron_prompt" && item.cronOccurrenceId
      ? [item.cronOccurrenceId]
      : [],
  );
  if (ids.length) return runtime.listener.cronOccurrences?.cancel(ids);
  return undefined;
}
