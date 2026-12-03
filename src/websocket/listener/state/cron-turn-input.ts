import type { QueueItem } from "@/queue/queue-runtime";
import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import { createCronOccurrenceLog } from "@/websocket/listener/state/journal-service-logs";
import type { StateOp } from "@/websocket/listener/state/journal-values";
import type {
  ConversationRuntime,
  DurableQueuedInput,
} from "@/websocket/listener/types";

export function cronTurnPayload(
  runtime: ConversationRuntime,
  item: QueueItem,
): DurableQueuedInput | undefined {
  if (
    !runtime.listener.journalCronOccurrences ||
    item.kind !== "cron_prompt" ||
    !item.cronOccurrenceId
  )
    return;
  const identity = { domain: "input" as const, id: item.cronOccurrenceId };
  return {
    identity,
    scope: { agentId: runtime.agentId, conversationId: runtime.conversationId },
    incoming: {
      type: "message",
      agentId: runtime.agentId ?? undefined,
      conversationId: runtime.conversationId,
      processOwnedTurn: true,
      suppressActingUserFallback: true,
      durableInputIdentities: [identity],
      messages: [
        {
          role: "user",
          content: item.text,
          otid: item.cronOccurrenceId,
          attribution: {},
        },
      ],
    },
  };
}

export async function prepareCronTurn(
  runtime: ConversationRuntime,
  items: readonly QueueItem[],
) {
  const journal = runtime.listener.acceptedInputDispositionLedger.journal;
  if (!journal) throw new Error("Missing cron turn journal");
  const ops: StateOp[] = [],
    undo: StateOp[] = [],
    payloads: DurableQueuedInput[] = [];
  const keys = new Set<string>();
  const log = createCronOccurrenceLog(journal.store);
  const ids = items.flatMap((item) =>
    item.kind === "cron_prompt" && item.cronOccurrenceId
      ? [item.cronOccurrenceId]
      : [],
  );
  await runtime.listener.waitForCronProjection?.(ids);
  for (const item of items) {
    const payload = cronTurnPayload(runtime, item);
    if (!payload || item.kind !== "cron_prompt" || !item.cronOccurrenceId)
      continue;
    const id = item.cronOccurrenceId,
      prior = journal.store.read("cron_occurrences", id);
    if (
      !prior ||
      prior.scope !== runtime.key ||
      !prior.value ||
      (typeof prior.value === "string" && log.read(id)?.state !== "claimed")
    )
      throw new Error("Cron turn no longer owns its claim");
    const key = dispositionKey(runtime.key, payload.identity);
    if (runtime.listener.acceptedInputDispositionLedger.entries.has(key))
      throw new Error("Cron input identity already exists");
    await journal.prepare(payload);
    keys.add(key);
    payloads.push(payload);
    ops.push(
      log.putOp(
        id,
        {
          id,
          taskId: item.cronTaskId,
          state: "started",
          epoch: journal.store.lease.owner.epoch,
        },
        runtime.key,
      ),
    );
    undo.push(prior);
  }
  return { ops, undo, payloads, keys };
}
