import { retireMcpOriginatorTokenOnMixedMerge } from "@/agent/mcp-originator-tokens";
import {
  type AttributedMessageCreate,
  withMessageAttribution,
} from "@/agent/message-attribution";
import { listTasks } from "@/cron/cron-store";
import { safeAppendCronRunLogForTask } from "@/cron/run-log";
import type {
  DequeuedBatch,
  QueueBlockedReason,
  QueueItem,
} from "@/queue/queue-runtime";
import { buildTaskNotificationContent } from "@/queue/turn-queue-runtime";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import {
  getStoredClientPreferences,
  normalizeClientPreferences,
} from "@/tools/client-preferences";
import type { QueueRemovalTransition } from "@/types/queue-update-protocol";
import { debugWarn } from "@/utils/debug";
import { getListenerBlockedReason } from "@/websocket/helpers/listener-queue-adapter";
import {
  markQueuedInputDispositionsStarted,
  ordinaryInputIdentity,
} from "@/websocket/listener/input-disposition";
import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import {
  cronTurnPayload,
  prepareCronTurn,
} from "@/websocket/listener/state/cron-turn-input";
import type { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { planRetirements } from "@/websocket/listener/state/journal-retirement";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import {
  inputOtids,
  planTurnInput,
} from "@/websocket/listener/state/turn-input-header";
import { turnCommitTicket } from "@/websocket/listener/state/turn-scope";
import {
  getOrCreateProcessTransport,
  getSubscribedListenerConnections,
} from "./connection";
import { getInboundImageFailureMode, hasImageContent } from "./image-policy";
import { getInboundClientMessageIds } from "./inbound-queue";
import { runDetachedListenerTask } from "./listener-task";
import {
  emitDequeuedUserMessage,
  emitLoopStatusUpdate,
} from "./protocol-outbound";
import { emitQueueUpdate } from "./queue-update-outbound";
import {
  emitListenerStatus,
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getListenerStatus,
  getPendingControlRequestCount,
} from "./runtime";
import { resolveRuntimeScope } from "./scope";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type {
  ConversationRuntime,
  IncomingMessage,
  InputIdentity,
  StartListenerOptions,
} from "./types";

export function itemIdentities(
  runtime: ConversationRuntime,
  items: readonly QueueItem[],
) {
  return items.flatMap((item) => {
    const cron = cronTurnPayload(runtime, item);
    if (cron) return [cron.identity];
    const identities = runtime.queuedMessagesByItemId.get(
      item.id,
    )?.durableInputIdentities;
    if (identities?.length) return [...identities];
    const fallback = ordinaryInputIdentity(item.clientMessageId);
    return fallback ? [fallback] : [];
  });
}
export function queueRemovalTransition(
  item: QueueItem,
  disposition: QueueRemovalTransition["disposition"],
): QueueRemovalTransition {
  return {
    client_message_id: item.clientMessageId ?? `cm-${item.id}`,
    disposition,
    source: item.source,
    ...(item.kind === "message" &&
      item.routingContext && { routing_context: item.routingContext }),
  };
}
export function getQueueItemScope(item?: QueueItem | null): {
  agent_id?: string;
  conversation_id?: string;
} {
  if (!item) {
    return {};
  }
  return {
    agent_id: item.agentId,
    conversation_id: item.conversationId,
  };
}

export function getQueueItemsScope(items: QueueItem[]): {
  agent_id?: string;
  conversation_id?: string;
} {
  const first = items[0];
  if (!first) {
    return {};
  }
  const sameScope = items.every(
    (item) =>
      (item.agentId ?? null) === (first.agentId ?? null) &&
      (item.conversationId ?? null) === (first.conversationId ?? null),
  );
  return sameScope ? getQueueItemScope(first) : {};
}

function hasSameQueueScope(a: QueueItem, b: QueueItem): boolean {
  return (
    (a.agentId ?? null) === (b.agentId ?? null) &&
    (a.conversationId ?? null) === (b.conversationId ?? null)
  );
}

function getBatchActingUserId(items: QueueItem[]): string | null | undefined {
  const userMessages = items.filter((item) => item.kind === "message");
  if (userMessages.length > 0) return userMessages.at(-1)?.actingUserId;

  if (items.some((item) => item.actingUserId === null)) return null;
  const actingUserId = items[0]?.actingUserId;
  if (
    !actingUserId ||
    items.some((item) => item.actingUserId !== actingUserId)
  ) {
    return undefined;
  }
  return actingUserId;
}

function batchOrigin(
  runtime: ConversationRuntime,
  items: readonly QueueItem[],
) {
  const ids = new Set<string>();
  let first: string | undefined;
  let firstHasToken = false;
  let mixed = false;
  for (const [index, item] of items.entries()) {
    const input =
      item.kind === "message"
        ? runtime.queuedMessagesByItemId.get(item.id)
        : undefined;
    const id = input?.mcpOriginatorSuperRunId;
    const hasToken = !!id && !!input?.mcpOriginatorTokenPresent;
    if (id) ids.add(id);
    if (!index) {
      first = id;
      firstHasToken = hasToken;
    } else if (first !== id || firstHasToken !== hasToken) mixed = true;
  }
  return { id: mixed ? undefined : first, retire: mixed ? [...ids] : [] };
}

const requestOtids = new WeakMap<QueueItem, string>();
function queueRequestOtid(item: QueueItem): string {
  if (item.kind === "cron_prompt" && item.cronOccurrenceId)
    return item.cronOccurrenceId;
  if (item.clientMessageId) return item.clientMessageId;
  const otid = requestOtids.get(item) ?? crypto.randomUUID();
  requestOtids.set(item, otid);
  return otid;
}

function getQueuedInputRoutingContexts(
  incoming: IncomingMessage,
  fallbackId?: string,
): NonNullable<IncomingMessage["routingContexts"]> {
  if (incoming.routingContexts) return incoming.routingContexts;
  const context = incoming.routingContext;
  if (!context) return [];
  const ids = getInboundClientMessageIds(incoming);
  return (ids.length ? ids : fallbackId ? [fallbackId] : []).map((id) => ({
    client_message_id: id,
    routing_context: context,
  }));
}

function buildQueuedTurnMessage(
  runtime: ConversationRuntime,
  batch: DequeuedBatch,
  imageFailureMode: IncomingMessage["imageFailureMode"],
): IncomingMessage | null {
  let template: IncomingMessage | undefined;
  const messages: IncomingMessage["messages"] = [];
  const durableInputIdentities: InputIdentity[] = [];
  const routingContexts: NonNullable<IncomingMessage["routingContexts"]> = [];
  const terminalConsumerIds = new Set<string>();
  const origin = batchOrigin(runtime, batch.items);
  const journal = runtime.listener.acceptedInputDispositionLedger?.journal;
  for (const item of batch.items) {
    const incoming = runtime.queuedMessagesByItemId.get(item.id);
    if (item.kind === "message" && incoming) {
      routingContexts.push(
        ...getQueuedInputRoutingContexts(incoming, item.clientMessageId),
      );
      template ??= {
        ...incoming,
        actingUserId: incoming.actingUserId ?? item.actingUserId ?? undefined,
      };
      durableInputIdentities.push(...(incoming.durableInputIdentities ?? []));
      for (const consumerId of incoming.terminalConsumerIds ?? []) {
        terminalConsumerIds.add(consumerId);
      }
      messages.push(
        ...incoming.messages.map((message) =>
          "content" in message
            ? withMessageAttribution(
                message,
                item.actingUserId ?? incoming.actingUserId,
              )
            : message,
        ),
      );
    } else if (item.kind === "message") {
      messages.push(
        withMessageAttribution(
          {
            role: "user",
            content: item.content,
            ...(journal && { otid: queueRequestOtid(item) }),
          },
          item.actingUserId ?? undefined,
        ),
      );
    } else {
      messages.push({
        role: "user",
        content:
          item.kind === "task_notification"
            ? buildTaskNotificationContent(item)
            : item.text,
        otid: journal ? queueRequestOtid(item) : crypto.randomUUID(),
        attribution: {},
      } satisfies AttributedMessageCreate);
    }
    const cron = cronTurnPayload(runtime, item);
    if (cron) durableInputIdentities.push(cron.identity);
    runtime.queuedMessagesByItemId.delete(item.id);
  }
  if (messages.length === 0) return null;
  const scopeItem = batch.items[0];
  const batchActingUserId = batch.items.some((item) => item.kind === "message")
    ? getBatchActingUserId(batch.items)
    : (template?.actingUserId ?? getBatchActingUserId(batch.items));
  for (const id of origin.retire) {
    runDetachedListenerTask("retire_mcp_originator_on_mixed_merge", () =>
      retireMcpOriginatorTokenOnMixedMerge(id),
    );
  }
  const cronOccurrenceIds = batch.items.flatMap((item) =>
    item.kind === "cron_prompt" && item.cronOccurrenceId
      ? [item.cronOccurrenceId]
      : [],
  );
  const processOwnedTurn = !batch.items.some((item) => item.kind === "message");
  return {
    type: "message",
    agentId: scopeItem?.agentId ?? runtime.agentId ?? undefined,
    conversationId: scopeItem?.conversationId ?? runtime.conversationId,
    ...template,
    ...(routingContexts.length && { routingContexts }),
    ...(cronOccurrenceIds.length ? { cronOccurrenceIds } : {}),
    imageFailureMode,
    mcpOriginatorSuperRunId: origin.id,
    ...(processOwnedTurn ? { processOwnedTurn: true } : {}),
    actingUserId: batchActingUserId ?? undefined,
    suppressActingUserFallback:
      batchActingUserId === null ||
      (batchActingUserId === undefined &&
        template?.suppressActingUserFallback === true),
    ...(durableInputIdentities.length > 0
      ? { durableInputIdentities: [...new Set(durableInputIdentities)] }
      : {}),
    ...(terminalConsumerIds.size > 0
      ? { terminalConsumerIds: [...terminalConsumerIds] }
      : {}),
    messages,
  };
}

function getDequeuedClientMessageIds(
  runtime: ConversationRuntime,
  batch: DequeuedBatch,
): string[] {
  const clientMessageIds = new Set<string>();
  for (const item of batch.items) {
    const queuedMessage = runtime.queuedMessagesByItemId.get(item.id);
    const inboundClientMessageIds = queuedMessage
      ? getInboundClientMessageIds(queuedMessage)
      : [];
    for (const clientMessageId of inboundClientMessageIds.length > 0
      ? inboundClientMessageIds
      : item.clientMessageId
        ? [item.clientMessageId]
        : []) {
      clientMessageIds.add(clientMessageId);
    }
    if (item.kind === "task_notification") {
      for (const clientMessageId of item.clientMessageIds ?? []) {
        clientMessageIds.add(clientMessageId);
      }
    }
  }
  return [...clientMessageIds];
}

export function shouldQueueInboundMessage(parsed: IncomingMessage): boolean {
  return parsed.messages.some((payload) => "content" in payload);
}

function selectQueuedItems(
  runtime: ConversationRuntime,
  options?: { continuation?: boolean },
) {
  const queuedItems = runtime.queueRuntime.peekReady();
  const firstQueuedItem = queuedItems[0];
  if (!firstQueuedItem) {
    return null;
  }

  let queueLen = 0;
  let hasMessage = false;
  let hasTaskNotification = false;
  let hasCronPrompt = false;
  let hasModContinue = false;
  let batchConnectionId: string | undefined;
  let batchImageFailureMode: "strict" | "drop" | null = null;
  let batchPreferences = JSON.stringify(
    getStoredClientPreferences(runtime.agentId, runtime.conversationId),
  );
  const isNoCoalesce = (candidate: (typeof queuedItems)[number]): boolean =>
    candidate.kind === "message" && candidate.noCoalesce === true;
  if (options?.continuation && isNoCoalesce(firstQueuedItem)) {
    return null;
  }
  for (const item of queuedItems) {
    if (!hasSameQueueScope(firstQueuedItem, item)) {
      break;
    }
    const incoming = runtime.queuedMessagesByItemId.get(item.id);
    if (incoming?.clientPreferences !== undefined) {
      const preferences = JSON.stringify(
        normalizeClientPreferences(incoming.clientPreferences),
      );
      if (
        preferences !== batchPreferences &&
        (queueLen > 0 || runtime.turnLifecycle.kind !== "idle")
      )
        break;
      batchPreferences = preferences;
    }
    if (queueLen > 0 && (isNoCoalesce(item) || isNoCoalesce(firstQueuedItem))) {
      break;
    }

    if (item.kind === "message") {
      const itemConnectionId = runtime.queuedMessagesByItemId.get(
        item.id,
      )?.connectionId;
      if (
        batchConnectionId !== undefined &&
        itemConnectionId !== undefined &&
        itemConnectionId !== batchConnectionId
      ) {
        break;
      }
      batchConnectionId ??= itemConnectionId;
      const hasImages = incoming
        ? incoming.messages.some(
            (message) =>
              "content" in message && hasImageContent(message.content),
          )
        : hasImageContent(item.content);
      if (hasImages) {
        const itemImageFailureMode = getInboundImageFailureMode(incoming);
        if (
          batchImageFailureMode !== null &&
          itemImageFailureMode !== batchImageFailureMode
        ) {
          break;
        }
        batchImageFailureMode = itemImageFailureMode;
      }
    }

    queueLen += 1;
    if (item.kind === "message") {
      hasMessage = true;
    }
    if (item.kind === "task_notification") {
      hasTaskNotification = true;
    }
    if (item.kind === "cron_prompt") {
      hasCronPrompt = true;
    }
    if (item.kind === "mod_continue") {
      hasModContinue = true;
    }
  }

  if (
    (!hasMessage &&
      !hasTaskNotification &&
      !hasCronPrompt &&
      !hasModContinue) ||
    queueLen === 0
  ) {
    return null;
  }

  return {
    items: queuedItems.slice(0, queueLen),
    imageFailureMode: batchImageFailureMode ?? undefined,
  };
}

type Selection = NonNullable<ReturnType<typeof selectQueuedItems>>;

function consumeSelection(runtime: ConversationRuntime, selection: Selection) {
  const dequeuedBatch = runtime.queueRuntime.consumeItems(
    selection.items.length,
  );
  if (!dequeuedBatch) {
    return null;
  }

  const cronItems = dequeuedBatch.items.filter(
    (item) => item.kind === "cron_prompt",
  );
  if (cronItems.length) {
    const runAtMs = Date.now();
    void listTasks()
      .then((tasks) => {
        const byId = new Map(tasks.map((task) => [task.id, task]));
        for (const item of cronItems) {
          const task = byId.get(item.cronTaskId);
          if (task && task.agent_id === item.agentId) {
            void safeAppendCronRunLogForTask(task, {
              status: "ok",
              outcome: "delivered",
              reason: "dequeued",
              queueItemId: item.id,
              conversationId: item.conversationId,
              runAtMs,
            });
          }
        }
      })
      .catch((error) =>
        debugWarn("Cron", "Error reading dequeued cron tasks:", error),
      );
  }

  const clientMessageIds = getDequeuedClientMessageIds(runtime, dequeuedBatch);
  const queuedTurn = buildQueuedTurnMessage(
    runtime,
    dequeuedBatch,
    selection.imageFailureMode,
  );
  if (!queuedTurn) {
    return null;
  }
  if (queuedTurn.routingContexts)
    runtime.turnLifecycle.currentLease?.routingContexts.push(
      ...queuedTurn.routingContexts,
    );
  if (clientMessageIds.length > 0) {
    runtime.dequeuedClientMessageIdsByBatchId.set(
      dequeuedBatch.batchId,
      clientMessageIds,
    );
  }
  if (queuedTurn.durableInputIdentities?.length) {
    runtime.dequeuedInputIdentitiesByBatchId.set(dequeuedBatch.batchId, [
      ...queuedTurn.durableInputIdentities,
    ]);
  }

  return {
    dequeuedBatch,
    queuedTurn,
  };
}

export function consumeQueuedTurn(
  runtime: ConversationRuntime,
  options?: { continuation?: boolean },
) {
  const selection = selectQueuedItems(runtime, options);
  return selection ? consumeSelection(runtime, selection) : null;
}

const pendingDequeues = new WeakMap<JournalInputLedger, Set<string>>();

export async function prepareCommittedQueuedTurn(
  runtime: ConversationRuntime,
  options?: {
    continuation?: boolean;
    recoveryLineageId?: string;
    parkedOriginator?: string | null;
  },
) {
  const journal = runtime.listener.acceptedInputDispositionLedger.journal;
  if (!journal) throw new Error("Missing listener journal");
  const selection = selectQueuedItems(runtime, options);
  const pending = pendingDequeues.get(journal) ?? new Set<string>();
  if (!selection || pending.has(runtime.key)) return () => null;
  const lease = runtime.turnLifecycle.currentLease;
  pendingDequeues.set(journal, pending);
  pending.add(runtime.key);
  try {
    const cron =
      runtime.listener.journalCronOccurrences &&
      selection.items.some((i) => i.kind === "cron_prompt")
        ? await prepareCronTurn(runtime, selection.items)
        : undefined;
    using _stage = cron && (await journal.stageInputs(cron.payloads));
    const ready = cron && runtime.queueRuntime.peekReady();
    if (
      cron &&
      (runtime.turnLifecycle.currentLease !== lease ||
        lease?.signal.aborted ||
        !cron.undo.every(
          (row) => journal.store.read(row.table, row.key) === row,
        ) ||
        !selection.items.every((item, i) => ready?.[i] === item))
    ) {
      pending.delete(runtime.key);
      return () => null;
    }
    if (!lease && runtime.agentId) {
      const prior = journalTurns(journal.store)
        .turns.reader(runtime.agentId, runtime.conversationId)
        .main();
      if (prior && !prior.recoveryClaimCompletion) {
        runtime.listener.scheduleRecordedRecovery?.(runtime);
        pending.delete(runtime.key);
        return () => null;
      }
    }
    const identities = itemIdentities(runtime, selection.items);
    const inputs = selection.items.flatMap((item) => {
      const input = runtime.queuedMessagesByItemId.get(item.id);
      return input
        ? [
            {
              ...input,
              routingContexts: getQueuedInputRoutingContexts(
                input,
                item.clientMessageId,
              ),
            },
          ]
        : [];
    });
    const otids = selection.items.flatMap((item) => {
      const input = runtime.queuedMessagesByItemId.get(item.id);
      return input ? inputOtids(input.messages) : [queueRequestOtid(item)];
    });
    const header = planTurnInput(
      runtime,
      inputs,
      identities,
      otids,
      getBatchActingUserId(selection.items),
      options?.recoveryLineageId,
    );
    if (cron && !header)
      throw new Error("Cron turn requires a durable turn header");
    const origin = batchOrigin(runtime, selection.items);
    if (
      options?.parkedOriginator !== undefined &&
      (options.parkedOriginator ?? undefined) !== origin.id
    ) {
      if (options.parkedOriginator)
        origin.retire.push(options.parkedOriginator);
      if (origin.id) origin.retire.push(origin.id);
    }
    const companion = header && {
      ops: [...header.ops, ...(cron?.ops ?? [])],
      installed: header.installed,
    };
    if (
      !markQueuedInputDispositionsStarted(
        runtime,
        identities,
        companion,
        cron?.payloads,
      )
    ) {
      pending.delete(runtime.key);
      return () => null;
    }
    const claimed = new Map<string, number | undefined>();
    for (const identity of identities) {
      const key = dispositionKey(runtime.key, identity);
      const entry =
        runtime.listener.acceptedInputDispositionLedger.entries.get(key);
      claimed.set(key, entry?.generation);
    }
    const store = journal.store;
    await store.durable(turnCommitTicket(store, runtime));
    let settled = false;
    return (current = true) => {
      if (settled) return null;
      settled = true;
      pending.delete(runtime.key);
      if (
        current &&
        !runtime.listener.intentionallyClosed &&
        !lease?.signal.aborted &&
        runtime.listener.conversationRuntimes.get(runtime.key) === runtime &&
        runtime.turnLifecycle.currentLease === lease &&
        journal.ownsQueuedInputs(claimed)
      ) {
        const ready = runtime.queueRuntime.peekReady();
        if (selection.items.every((item, i) => item === ready[i])) {
          const batch = consumeSelection(runtime, selection);
          if (batch) {
            const retirement = planRetirements(
              store,
              runtime.key,
              origin.retire,
              "headerless",
            );
            if (retirement) {
              const accepted =
                header?.ops.filter(
                  (row) =>
                    (row.table === "turns" || row.table === "lineages") &&
                    store.read(row.table, row.key)?.value === row.value,
                ) ?? [];
              store.apply(store.revision, [...accepted, ...retirement.ops]);
            }
            return batch;
          }
        }
      }
      const undo = header?.undo();
      if (undo && cron) undo.ops.push(...cron.undo);
      journal.returnQueuedInputs(
        runtime.key,
        claimed,
        undo,
        undo && cron?.keys,
      );
      return null;
    };
  } catch (error) {
    pending.delete(runtime.key);
    throw error;
  }
}

function computeListenerQueueBlockedReason(
  runtime: ConversationRuntime,
): QueueBlockedReason | null {
  const activeScope = resolveRuntimeScope(runtime.listener, {
    agent_id: runtime.agentId,
    conversation_id: runtime.conversationId,
  });
  return getListenerBlockedReason(
    runtime.turnLifecycle.snapshot(),
    activeScope
      ? getPendingControlRequestCount(runtime.listener, activeScope)
      : 0,
  );
}

function emitTurnBoundaryStatus(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
): void {
  if (!isListenerTransportOpen(socket)) {
    return;
  }
  const scope = {
    agent_id: runtime.agentId,
    conversation_id: runtime.conversationId,
  };
  emitQueueUpdate(socket, runtime, scope);
  emitLoopStatusUpdate(socket, runtime, scope);
}

function reportQueueStatusCallbackError(error: unknown): void {
  trackBoundaryError({
    errorType: "listener_status_callback_failed",
    error,
    context: "listener_queue_pump",
  });
  debugWarn("Listen", "Error in listener status callback:", error);
}

function emitQueueListenerStatus(
  runtime: ConversationRuntime,
  opts: StartListenerOptions,
): void {
  try {
    emitListenerStatus(
      runtime.listener,
      opts.onStatusChange,
      opts.connectionId,
    );
  } catch (error) {
    reportQueueStatusCallbackError(error);
  }
}

function emitQueuePumpBoundary(operation: () => void): void {
  try {
    operation();
  } catch (error) {
    trackBoundaryError({
      errorType: "listener_queue_boundary_failed",
      error,
      context: "listener_queue_pump",
    });
    debugWarn("Listen", "Error emitting listener queue boundary:", error);
  }
}

function resolveQueuePumpTransport(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
): ListenerTransport | null {
  const first = runtime.queueRuntime.peekReady()[0];
  if (
    first?.kind === "message" &&
    first.noCoalesce === true &&
    runtime.queuedMessagesByItemId.get(first.id)?.processOwnedTurn === true
  ) {
    return getOrCreateProcessTransport(runtime.listener);
  }
  if (
    runtime.listener.connections.size > 0 ||
    runtime.listener.processTransport !== null
  ) {
    const transport = getOrCreateProcessTransport(runtime.listener);
    if (!isListenerTransportOpen(transport)) return null;
    const localConnection = [...runtime.listener.connections.values()].some(
      (connection) =>
        connection.initialized &&
        "kind" in connection.writer &&
        connection.writer.kind === "local" &&
        isListenerTransportOpen(connection.writer),
    );
    const hasClientInput = runtime.queueRuntime
      .peekReady()
      .some((item) => item.source === "user");
    if (
      !localConnection &&
      hasClientInput &&
      getSubscribedListenerConnections(runtime.listener, {
        agent_id: runtime.agentId,
        conversation_id: runtime.conversationId,
      }).length === 0
    ) {
      return null;
    }
    return transport;
  }
  return isListenerTransportOpen(socket) ? socket : null;
}

async function drainQueuedMessages(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: (
    queuedTurn: IncomingMessage,
    dequeuedBatch: DequeuedBatch,
  ) => Promise<void>,
): Promise<void> {
  if (runtime.queuePumpActive) {
    return;
  }

  runtime.queuePumpActive = true;
  try {
    while (true) {
      if (
        runtime.listener !== getActiveRuntime() ||
        runtime.listener.intentionallyClosed
      ) {
        return;
      }

      const turnTransport = resolveQueuePumpTransport(runtime, socket);
      if (!turnTransport) return;

      const blockedReason = computeListenerQueueBlockedReason(runtime);
      if (blockedReason) {
        runtime.queueRuntime.tryDequeue(blockedReason);
        return;
      }

      if (runtime.queueRuntime.readyLength === 0) {
        if (runtime.queueRuntime.length > 0) {
          runtime.queueRuntime.tryDequeue("paused_by_user");
        }
        return;
      }

      const consumedQueuedTurn = runtime.listener.acceptedInputDispositionLedger
        ?.journal
        ? (await prepareCommittedQueuedTurn(runtime))()
        : consumeQueuedTurn(runtime);
      if (!consumedQueuedTurn) {
        return;
      }

      const { dequeuedBatch, queuedTurn } = consumedQueuedTurn;
      emitQueuePumpBoundary(() =>
        emitDequeuedUserMessage(
          turnTransport,
          runtime,
          queuedTurn,
          dequeuedBatch,
        ),
      );
      emitQueuePumpBoundary(() =>
        emitQueueUpdate(turnTransport, runtime, {
          agent_id: runtime.agentId,
          conversation_id: runtime.conversationId,
        }),
      );

      const preTurnStatus =
        getListenerStatus(runtime.listener) === "processing"
          ? "processing"
          : "receiving";
      if (
        opts.connectionId &&
        runtime.listener.lastEmittedStatus !== preTurnStatus
      ) {
        runtime.listener.lastEmittedStatus = preTurnStatus;
        try {
          opts.onStatusChange?.(preTurnStatus, opts.connectionId);
        } catch (error) {
          reportQueueStatusCallbackError(error);
        }
      }
      const release =
        queuedTurn.cronOccurrenceIds &&
        runtime.listener.cronOccurrences?.afterDispatch(
          queuedTurn.cronOccurrenceIds,
        );
      try {
        await processQueuedTurn(queuedTurn, dequeuedBatch);
      } finally {
        release?.();
      }
      emitQueueListenerStatus(runtime, opts);
      const endTransport = resolveQueuePumpTransport(runtime, socket);
      if (endTransport) {
        emitQueuePumpBoundary(() =>
          emitTurnBoundaryStatus(runtime, endTransport),
        );
      }
      evictConversationRuntimeIfIdle(runtime);
    }
  } finally {
    runtime.queuePumpActive = false;
    evictConversationRuntimeIfIdle(runtime);
  }
}

export function scheduleQueuePump(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: (
    queuedTurn: IncomingMessage,
    dequeuedBatch: DequeuedBatch,
  ) => Promise<void>,
): void {
  if (runtime.queuePumpScheduled) {
    return;
  }
  runtime.queuePumpScheduled = true;
  runtime.messageQueue = runtime.messageQueue
    .then(async () => {
      runtime.queuePumpScheduled = false;
      if (
        runtime.listener !== getActiveRuntime() ||
        runtime.listener.intentionallyClosed
      ) {
        return;
      }
      await drainQueuedMessages(runtime, socket, opts, processQueuedTurn);
    })
    .catch((error: unknown) => {
      runtime.queuePumpScheduled = false;
      trackBoundaryError({
        errorType: "listener_queue_pump_failed",
        error,
        context: "listener_queue_pump",
      });
      debugWarn("Listen", "Error in queue pump:", error);
      emitQueueListenerStatus(runtime, opts);
      evictConversationRuntimeIfIdle(runtime);
    });
}
