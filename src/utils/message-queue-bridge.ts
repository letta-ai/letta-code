import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";

export type QueuedMessage = {
  kind: "user" | "task_notification";
  text: string;
  content?: MessageCreate["content"];
  source?: "cron";
  agentId?: string;
  conversationId?: string;
  actingUserId?: string | null;
  clientMessageIds?: string[];
  queueItemId?: string;
  paused?: boolean;
};

type QueueEntry = {
  kind: string;
  text?: string;
  agentId?: string;
  conversationId?: string;
};

function taskHeader(item: QueueEntry) {
  if (item.kind !== "task_notification") return;
  return item.text?.match(
    /^<task-notification>\s*<task-id>([^<]+)<\/task-id>\s*(?:<seq>\d+<\/seq>\s*)?<status>(running|waiting|completed|failed|stopped|timed_out)<\/status>/,
  );
}

export function supersededProgressIndex(
  queue: readonly (QueueEntry | null)[],
  incoming: QueueEntry,
): number {
  const header = taskHeader(incoming);
  if (!header) return -1;
  return queue.findIndex((item) => {
    if (
      !item ||
      item.agentId !== incoming.agentId ||
      item.conversationId !== incoming.conversationId
    )
      return false;
    const previous = taskHeader(item);
    return previous?.[2] === "running" && previous[1] === header[1];
  });
}

export function appendQueuedMessage<T extends QueueEntry>(
  queue: T[],
  message: T,
): void {
  const index = supersededProgressIndex(queue, message);
  if (index !== -1) queue.splice(index, 1);
  queue.push(message);
}

type QueueAdder = (message: QueuedMessage) => void;

let queueAdder: QueueAdder | null = null;
const pendingMessages: QueuedMessage[] = [];
const MAX_PENDING_MESSAGES = 10;

export function setMessageQueueAdder(fn: QueueAdder | null): void {
  queueAdder = fn;
  if (queueAdder && pendingMessages.length > 0) {
    for (const message of pendingMessages) {
      queueAdder(message);
    }
    pendingMessages.length = 0;
  }
}

export function addToMessageQueue(message: QueuedMessage): void {
  if (queueAdder) {
    queueAdder(message);
    return;
  }
  appendQueuedMessage(pendingMessages, message);
  if (pendingMessages.length > MAX_PENDING_MESSAGES) pendingMessages.shift();
}

export function isQueueBridgeConnected(): boolean {
  return queueAdder !== null;
}

export function clearPendingMessages(): void {
  pendingMessages.length = 0;
}
