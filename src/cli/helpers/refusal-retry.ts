export type RefusalRetryDiscard = { messageIds: string[] };

type DiscardableLine = {
  kind: string;
  phase?: string;
  messageId?: string;
  toolCallId?: string;
};

type DiscardableBuffers = {
  order: string[];
  byId: Map<string, DiscardableLine>;
  toolCallIdToLineId: Map<string, string>;
  serverToolCalls: Map<string, unknown>;
  splitCounters: Map<string, number>;
  assistantCanonicalByMessageId: Map<string, string>;
  assistantCanonicalByOtid: Map<string, string>;
  reasoningCanonicalByMessageId: Map<string, string>;
  reasoningCanonicalByOtid: Map<string, string>;
  lastOtid: string | null;
  approvalsPending: boolean;
};

const ATTEMPT_LINE_KINDS = new Set(["assistant", "reasoning", "tool_call"]);

export function readRefusalRetryDiscard(
  chunk: unknown,
): RefusalRetryDiscard | null {
  if (typeof chunk !== "object" || chunk === null) return null;
  const event = chunk as {
    message_type?: unknown;
    event_type?: unknown;
    event_data?: { discard_attempt?: unknown; message_ids?: unknown } | null;
  };
  if (
    event.message_type !== "event_message" ||
    event.event_type !== "refusal_retry" ||
    event.event_data?.discard_attempt !== true
  ) {
    return null;
  }
  const rawIds = event.event_data.message_ids;
  const messageIds = Array.isArray(rawIds)
    ? rawIds.filter((id): id is string => typeof id === "string" && !!id)
    : [];
  return { messageIds };
}

export function isDiscardedByRefusalRetry(
  item: { messageId?: string },
  discard: RefusalRetryDiscard,
): boolean {
  if (discard.messageIds.length === 0) return true;
  return !!item.messageId && discard.messageIds.includes(item.messageId);
}

export function pruneDiscardedApprovals<T extends { messageId?: string }>(
  approvals: T[] | undefined,
  discards: RefusalRetryDiscard[] | undefined,
): T[] {
  return (approvals ?? []).filter(
    (approval) =>
      !discards?.some((discard) =>
        isDiscardedByRefusalRetry(approval, discard),
      ),
  );
}

function isRefusedAttemptLine(
  lineId: string,
  line: DiscardableLine,
  discard: RefusalRetryDiscard,
): boolean {
  if (!ATTEMPT_LINE_KINDS.has(line.kind)) return false;
  if (discard.messageIds.length === 0) return line.phase !== "finished";
  return (
    discard.messageIds.includes(lineId) ||
    (!!line.messageId && discard.messageIds.includes(line.messageId))
  );
}

function deleteAliases(
  aliases: Map<string, string>,
  removedLineIds: Set<string>,
  messageIds: string[],
): void {
  for (const [key, lineId] of aliases) {
    if (removedLineIds.has(lineId) || messageIds.includes(key)) {
      aliases.delete(key);
    }
  }
}

export function discardRefusedAttemptLines(
  b: DiscardableBuffers,
  chunk: unknown,
): boolean {
  const discard = readRefusalRetryDiscard(chunk);
  if (!discard) return false;

  const removedLineIds = new Set<string>();
  for (const [lineId, line] of b.byId) {
    if (!isRefusedAttemptLine(lineId, line, discard)) continue;
    removedLineIds.add(lineId);
    b.byId.delete(lineId);
    b.splitCounters.delete(lineId);
    if (line.toolCallId) {
      b.toolCallIdToLineId.delete(line.toolCallId);
      b.serverToolCalls.delete(line.toolCallId);
    }
  }
  if (removedLineIds.size > 0) {
    b.order = b.order.filter((lineId) => !removedLineIds.has(lineId));
  }

  for (const aliases of [
    b.assistantCanonicalByMessageId,
    b.assistantCanonicalByOtid,
    b.reasoningCanonicalByMessageId,
    b.reasoningCanonicalByOtid,
  ]) {
    deleteAliases(aliases, removedLineIds, discard.messageIds);
  }
  if (b.lastOtid && removedLineIds.has(b.lastOtid)) b.lastOtid = null;
  b.approvalsPending = Array.from(b.byId.values()).some(
    (line) => line.kind === "tool_call" && line.phase === "ready",
  );
  return true;
}
