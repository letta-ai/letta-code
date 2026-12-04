import type { QueueMessage, QueueUpdateMessage } from "@/types/protocol_v2";
import type { QueueRemovalTransition } from "@/types/queue-update-protocol";
import { TO_SUBSCRIBERS } from "./connection";
import { boundedDisplayContent } from "./dequeued-display-content";
import { WIRE_LIMITS } from "./outbound-scheduler";
import { emitProtocolV2Message } from "./protocol-outbound";
import { getConversationRuntime, getConversationRuntimeKey } from "./runtime";
import {
  getListenerRuntime,
  getScopeForRuntime,
  type PartialRuntimeScope,
  type RuntimeCarrier,
  resolveScopedAgentId,
  resolveScopedConversationId,
} from "./scope";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { ListenerMessageRouting, ListenerRuntime } from "./types";

type PendingQueueEmit = {
  scope?: PartialRuntimeScope;
  removed: QueueRemovalTransition[];
};

const pendingQueueEmitsByRuntime = new WeakMap<
  ListenerRuntime,
  Map<string, PendingQueueEmit>
>();

function queueEmitScopeKey(scope: PendingQueueEmit["scope"]): string {
  return JSON.stringify([
    scope?.agent_id ?? null,
    scope?.conversation_id ?? null,
  ]);
}

function appendQueueRemovals(
  target: QueueRemovalTransition[],
  removed: readonly QueueRemovalTransition[],
): void {
  const known = new Set(
    target.map(
      (transition) =>
        `${transition.client_message_id}:${transition.disposition}`,
    ),
  );
  for (const transition of removed) {
    const key = `${transition.client_message_id}:${transition.disposition}`;
    if (known.has(key)) continue;
    known.add(key);
    target.push(transition);
  }
}

export function scheduleQueueEmit(
  runtime: ListenerRuntime,
  scope?: PartialRuntimeScope,
  removed: readonly QueueRemovalTransition[] = [],
): void {
  runtime.pendingQueueEmitScope = scope;
  let pendingByScope = pendingQueueEmitsByRuntime.get(runtime);
  if (!pendingByScope) {
    pendingByScope = new Map();
    pendingQueueEmitsByRuntime.set(runtime, pendingByScope);
  }
  const key = queueEmitScopeKey(scope);
  const pending = pendingByScope.get(key) ?? { scope, removed: [] };
  appendQueueRemovals(pending.removed, removed);
  pendingByScope.set(key, pending);

  if (runtime.queueEmitScheduled) return;
  runtime.queueEmitScheduled = true;

  queueMicrotask(() => {
    runtime.queueEmitScheduled = false;
    runtime.pendingQueueEmitScope = undefined;
    const pendingEmits = pendingQueueEmitsByRuntime.get(runtime);
    pendingQueueEmitsByRuntime.delete(runtime);
    for (const pendingEmit of pendingEmits?.values() ?? []) {
      emitQueueUpdateIfOpen(runtime, pendingEmit.scope, pendingEmit.removed);
    }
  });
}

export function buildQueueSnapshot(
  runtime: RuntimeCarrier,
  params?: PartialRuntimeScope,
): QueueMessage[] {
  const listener = getListenerRuntime(runtime);
  if (!listener) {
    return [];
  }
  const scope = getScopeForRuntime(runtime, params);
  const conversationRuntime = getConversationRuntime(
    listener,
    resolveScopedAgentId(listener, scope),
    resolveScopedConversationId(listener, scope),
  );
  const items = conversationRuntime?.queueRuntime.items ?? [];
  const contentBudget =
    WIRE_LIMITS.SCOPE_BYTES / (2 * Math.max(1, items.length));
  return items.map((item) => ({
    id: item.id,
    client_message_id: item.clientMessageId ?? `cm-${item.id}`,
    kind: item.kind,
    source: item.source,
    content: boundedDisplayContent(
      item.kind === "message" ? item.content : item.text,
      contentBudget,
    ),
    enqueued_at: new Date(item.enqueuedAt).toISOString(),
    ...(item.paused ? { paused: true } : {}),
  }));
}

export function emitQueueUpdate(
  socket: ListenerTransport,
  runtime: RuntimeCarrier,
  scope?: PartialRuntimeScope,
  routing: ListenerMessageRouting = TO_SUBSCRIBERS,
  removed: readonly QueueRemovalTransition[] = [],
): void {
  const listener = getListenerRuntime(runtime);
  if (!listener) {
    return;
  }
  const resolvedScope = getScopeForRuntime(runtime, scope);
  const message: Omit<
    QueueUpdateMessage,
    "runtime" | "event_seq" | "emitted_at" | "idempotency_key"
  > = {
    type: "update_queue",
    queue: buildQueueSnapshot(runtime, resolvedScope),
    removed: [...removed],
  };
  const state = listener.acceptedInputDispositionLedger?.journal?.store;
  const isCurrent = state
    ? () => state.lease.isHeld && !listener.intentionallyClosed
    : undefined;
  if (isCurrent?.() === false) return;
  const ready = state?.pendingDurability(
    getConversationRuntimeKey(
      resolvedScope.agent_id,
      resolvedScope.conversation_id,
    ),
  );
  emitProtocolV2Message(
    socket,
    runtime,
    message,
    resolvedScope,
    routing,
    true,
    { ready, isCurrent },
  );
}

export function emitQueueUpdateIfOpen(
  runtime: RuntimeCarrier,
  scope?: PartialRuntimeScope,
  removed: readonly QueueRemovalTransition[] = [],
): void {
  const listener = getListenerRuntime(runtime);
  const transport = listener?.transport ?? listener?.socket;
  if (transport && isListenerTransportOpen(transport)) {
    emitQueueUpdate(transport, runtime, scope, TO_SUBSCRIBERS, removed);
  }
}
