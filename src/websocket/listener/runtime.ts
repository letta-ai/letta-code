import { ConversationBusyError } from "@/backend/conversation-busy";
import { createContextTracker } from "@/cli/helpers/context-tracker";
import { createSharedReminderState } from "@/reminders/state";
import type { PendingControlRequest } from "@/types/protocol_v2";
import { redactWsEventForLogging } from "@/websocket/ws-event-redaction";
import { hasRunningBackgroundWork } from "./background-process-snapshot";
import { getWorkingDirectoryScopeKey } from "./cwd";
import { cancelFailedTeleportCleanup } from "./failed-teleport-cleanup";
import {
  normalizeConversationId,
  normalizeCwdAgentId,
  resolveScopedAgentId,
  resolveScopedConversationId,
} from "./scope";
import { releaseListenerTurnContext } from "./turn-context";
import { TurnLifecycle } from "./turn-lifecycle";
import type {
  ConversationRuntime,
  ListenerRuntime,
  RecoveredApprovalState,
  StartListenerOptions,
} from "./types";

let activeRuntime: ListenerRuntime | null = null;
let activeRuntimeAuthorityEpoch = 0;
const authorityEpochByRuntime = new WeakMap<ListenerRuntime, number>();

export function getActiveRuntime(): ListenerRuntime | null {
  return activeRuntime;
}

export function getLatestRuntimeAuthorityEpoch(): number {
  return activeRuntimeAuthorityEpoch;
}

export function getRuntimeAuthorityEpoch(
  runtime: ListenerRuntime,
): number | null {
  return authorityEpochByRuntime.get(runtime) ?? null;
}

export function setActiveRuntime(runtime: ListenerRuntime | null): void {
  if (runtime !== null && runtime !== activeRuntime) {
    if (activeRuntime) clearListenerRetryTimers(activeRuntime);
    activeRuntimeAuthorityEpoch += 1;
    authorityEpochByRuntime.set(runtime, activeRuntimeAuthorityEpoch);
  }
  activeRuntime = runtime;
}

export function safeEmitWsEvent(
  direction: "send" | "recv",
  label: "client" | "protocol" | "control" | "lifecycle",
  event: unknown,
): void {
  try {
    activeRuntime?.onWsEvent?.(
      direction,
      label,
      redactWsEventForLogging(event),
    );
  } catch {}
}

export function nextEventSeq(runtime: ListenerRuntime | null): number | null {
  if (!runtime) {
    return null;
  }
  runtime.eventSeqCounter += 1;
  return runtime.eventSeqCounter;
}

function clearListenerRetryTimers(runtime: ListenerRuntime): void {
  if (runtime.durableQueueRestoreTimer) {
    clearTimeout(runtime.durableQueueRestoreTimer);
    runtime.durableQueueRestoreTimer = undefined;
  }
  runtime.durableQueueRestoreScheduled = false;
  runtime.durableQueueRestoreRerunRequested = false;
  runtime.durableQueueRestoreFailures = 0;
  runtime.scheduleRestoredQueuePumps = undefined;
  cancelFailedTeleportCleanup(runtime);
}

export function clearRuntimeTimers(runtime: ListenerRuntime): void {
  clearListenerRetryTimers(runtime);
  if (runtime.reconnectTimeout) {
    clearTimeout(runtime.reconnectTimeout);
    runtime.reconnectTimeout = null;
  }
  if (runtime.heartbeatInterval) {
    clearInterval(runtime.heartbeatInterval);
    runtime.heartbeatInterval = null;
  }
}

export const WORKTREE_WATCHER_IDLE_STOP_MS = 30 * 60 * 1000;

type WatcherIdleStop = {
  timer: ReturnType<typeof setTimeout>;
  watcher: { abort: AbortController };
};

const watcherIdleStopsByListener = new WeakMap<
  ListenerRuntime,
  Map<string, WatcherIdleStop>
>();

function scheduleWorktreeWatcherIdleStop(
  listener: ListenerRuntime,
  runtime: ConversationRuntime,
): void {
  const scopeKey = getWorkingDirectoryScopeKey(
    runtime.agentId,
    runtime.conversationId,
  );
  const watcher = listener.worktreeWatcherByConversation.get(scopeKey);
  if (!watcher) return;

  let stops = watcherIdleStopsByListener.get(listener);
  if (!stops) {
    stops = new Map();
    watcherIdleStopsByListener.set(listener, stops);
  }
  const existing = stops.get(scopeKey);
  if (existing) {
    if (existing.watcher === watcher) return;
    clearTimeout(existing.timer);
  }

  const timer = setTimeout(() => {
    fireWatcherIdleStop(listener, scopeKey, watcher);
  }, WORKTREE_WATCHER_IDLE_STOP_MS);
  (timer as { unref?: () => void }).unref?.();
  stops.set(scopeKey, { timer, watcher });
}

function fireWatcherIdleStop(
  listener: ListenerRuntime,
  scopeKey: string,
  watcher: WatcherIdleStop["watcher"],
): void {
  watcherIdleStopsByListener.get(listener)?.delete(scopeKey);
  if (listener.worktreeWatcherByConversation.get(scopeKey) === watcher) {
    watcher.abort.abort();
    listener.worktreeWatcherByConversation.delete(scopeKey);
  }
}

export const __watcherIdleStopTestUtils = {
  firePending(listener: ListenerRuntime): void {
    const stops = watcherIdleStopsByListener.get(listener);
    if (!stops) return;
    for (const [scopeKey, pending] of [...stops.entries()]) {
      clearTimeout(pending.timer);
      fireWatcherIdleStop(listener, scopeKey, pending.watcher);
    }
  },
  hasPending(listener: ListenerRuntime, scopeKey: string): boolean {
    return watcherIdleStopsByListener.get(listener)?.has(scopeKey) ?? false;
  },
};

function cancelWorktreeWatcherIdleStop(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): void {
  const stops = watcherIdleStopsByListener.get(listener);
  if (!stops) return;
  const scopeKey = getWorkingDirectoryScopeKey(agentId, conversationId);
  const pending = stops.get(scopeKey);
  if (pending) {
    clearTimeout(pending.timer);
    stops.delete(scopeKey);
  }
}

const pendingRecoveryRequests = new WeakMap<
  ListenerRuntime,
  Set<{ id: string }>
>();

export function trackRecoveryRequest(runtime: ConversationRuntime): () => void {
  const listener = runtime.listener;
  let requests = pendingRecoveryRequests.get(listener);
  if (!requests) {
    requests = new Set();
    pendingRecoveryRequests.set(listener, requests);
  }
  const request = { id: runtime.conversationId };
  requests.add(request);
  return () => requests.delete(request);
}

export function conversationHasRecoveryWork(
  listener: ListenerRuntime,
  id: string,
): boolean {
  for (const claim of listener.activeRecoveryClaims ?? []) {
    if (claim.conversationId === id) return true;
  }
  for (const request of pendingRecoveryRequests.get(listener) ?? []) {
    if (request.id === id) return true;
  }
  return false;
}

export function conversationHasWork(runtime: ConversationRuntime): boolean {
  return (
    conversationHasRecoveryWork(runtime.listener, runtime.conversationId) ||
    runtime.turnLifecycle.kind !== "idle" ||
    (runtime.expectedTeleportId !== null &&
      (runtime.expectedTeleportExpiresAt === null ||
        runtime.expectedTeleportExpiresAt > Date.now())) ||
    runtime.queuePumpActive ||
    runtime.queuePumpScheduled ||
    runtime.pendingInboundDispatches > 0 ||
    runtime.pendingTurns > 0 ||
    runtime.pendingApprovalResolvers.size > 0 ||
    runtime.pendingApprovalBatchByToolCallId.size > 0 ||
    runtime.recoveredApprovalState !== null ||
    runtime.pendingInterruptedResults !== null ||
    runtime.pendingInterruptedContext !== null ||
    (runtime.pendingInterruptedToolCallIds?.length ?? 0) > 0 ||
    runtime.queuedMessagesByItemId.size > 0 ||
    runtime.queueRuntime?.length > 0 ||
    (runtime.agentId !== null &&
      hasRunningBackgroundWork(runtime.agentId, runtime.conversationId))
  );
}

export function evictConversationRuntimeIfIdle(
  runtime: ConversationRuntime,
): boolean {
  if (
    conversationHasWork(runtime) ||
    ((runtime.workspaceSandbox !== undefined ||
      runtime.executionSettings !== undefined) &&
      runtime.listener.connectionIdsByRuntimeKey.has(runtime.key))
  )
    return false;
  return removeConversationRuntime(runtime);
}

export function removeConversationRuntime(
  runtime: ConversationRuntime,
): boolean {
  if (runtime.listener.conversationRuntimes.get(runtime.key) !== runtime) {
    return false;
  }

  runtime.listener.conversationRuntimes.delete(runtime.key);
  scheduleWorktreeWatcherIdleStop(runtime.listener, runtime);
  if (
    runtime.listener.pendingQueueEmitScope?.agent_id === runtime.agentId &&
    normalizeConversationId(
      runtime.listener.pendingQueueEmitScope?.conversation_id,
    ) === runtime.conversationId
  ) {
    runtime.listener.pendingQueueEmitScope = undefined;
  }
  return true;
}

export function getListenerStatus(
  listener: ListenerRuntime,
): "idle" | "receiving" | "processing" {
  let hasPendingTurns = false;
  for (const runtime of listener.conversationRuntimes.values()) {
    if (runtime.isProcessing) {
      return "processing";
    }
    if (runtime.pendingTurns > 0) {
      hasPendingTurns = true;
    }
  }
  return hasPendingTurns ? "receiving" : "idle";
}

export function emitListenerStatus(
  listener: ListenerRuntime,
  onStatusChange: StartListenerOptions["onStatusChange"] | undefined,
  connectionId: string | undefined,
): void {
  if (!connectionId) {
    return;
  }
  const status = getListenerStatus(listener);
  if (listener.lastEmittedStatus === status) {
    return;
  }
  listener.lastEmittedStatus = status;
  onStatusChange?.(status, connectionId);
}

export function getConversationRuntimeKey(
  agentId?: string | null,
  conversationId?: string | null,
): string {
  const normalizedConversationId = normalizeConversationId(conversationId);
  const normalizedAgentId = normalizeCwdAgentId(agentId);
  return `agent:${normalizedAgentId ?? "__unknown__"}::conversation:${normalizedConversationId}`;
}

const sidebandScopesByListener = new WeakMap<ListenerRuntime, Set<string>>();

export function isSidebandOnlyScope(
  listener: ListenerRuntime,
  key: string,
): boolean {
  return sidebandScopesByListener.get(listener)?.has(key) ?? false;
}

export function markSidebandOnlyScope(
  listener: ListenerRuntime,
  key: string,
): void {
  let scopes = sidebandScopesByListener.get(listener);
  if (!scopes) {
    scopes = new Set();
    sidebandScopesByListener.set(listener, scopes);
  }
  scopes.add(key);
}

export function markLocalTurnScope(runtime: ConversationRuntime): void {
  sidebandScopesByListener.get(runtime.listener)?.delete(runtime.key);
}

export function createConversationRuntime(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): ConversationRuntime {
  const normalizedAgentId = normalizeCwdAgentId(agentId);
  const normalizedConversationId = normalizeConversationId(conversationId);
  const runtimeKey = getConversationRuntimeKey(
    normalizedAgentId,
    normalizedConversationId,
  );
  cancelWorktreeWatcherIdleStop(
    listener,
    normalizedAgentId,
    normalizedConversationId,
  );
  const turnLifecycle = new TurnLifecycle();
  const conversationRuntime: ConversationRuntime = {
    listener,
    key: runtimeKey,
    agentId: normalizedAgentId,
    conversationId: normalizedConversationId,
    skillSources: listener.skillSourcesByConversation
      .get(runtimeKey)
      ?.sources.slice(),
    bundledSkills: listener.skillSourcesByConversation
      .get(runtimeKey)
      ?.bundledSkills?.slice(),
    workspaceSandbox: undefined,
    activeConnectionId: null,
    turnLifecycle,
    messageQueue: Promise.resolve(),
    pendingApprovalResolvers: new Map(),
    recoveredApprovalState: null,
    expectedTeleportId: null,
    expectedTeleportExpiresAt: null,
    get lastStopReason() {
      return turnLifecycle.lastStopReason;
    },
    lastTerminalLoopErrorMessage: null,
    lastTerminalLoopErrorRunId: null,
    get isProcessing() {
      return turnLifecycle.isProcessing;
    },
    get activeWorkingDirectory() {
      return turnLifecycle.activeWorkingDirectory;
    },
    expectedWorktreePath: null,
    expectedWorktreeExpiresAt: null,
    get activeRunId() {
      return turnLifecycle.activeRunId;
    },
    get cancelRequested() {
      return turnLifecycle.cancelRequested;
    },
    queueRuntime: null as unknown as ConversationRuntime["queueRuntime"],
    queuedMessagesByItemId: new Map(),
    dequeuedClientMessageIdsByBatchId: new Map(),
    dequeuedInputIdentitiesByBatchId: new Map(),
    queuePumpActive: false,
    queuePumpScheduled: false,
    pendingInboundDispatches: 0,
    pendingTurns: 0,
    get loopStatus() {
      return turnLifecycle.loopStatus;
    },
    currentToolset: null,
    currentToolsetPreference: "auto",
    currentLoadedTools: [],
    currentAvailableSkills: [],
    transientChannelRuntimeTools: false,
    pendingApprovalBatchByToolCallId: new Map(),
    approvalMessageIdByToolCallId: new Map(),
    pendingInterruptedResults: null,
    pendingInterruptedContext: null,
    continuationEpoch: 0,
    pendingInterruptedToolCallIds: null,
    pendingTerminalDeliveryCount: 0,
    reminderState:
      listener.reminderStateByConversation.get(runtimeKey) ??
      (() => {
        const state = createSharedReminderState();
        listener.reminderStateByConversation.set(runtimeKey, state);
        return state;
      })(),
    contextTracker:
      listener.contextTrackerByConversation.get(runtimeKey) ??
      (() => {
        const tracker = createContextTracker();
        listener.contextTrackerByConversation.set(runtimeKey, tracker);
        return tracker;
      })(),
  };
  listener.conversationRuntimes.set(
    conversationRuntime.key,
    conversationRuntime,
  );
  return conversationRuntime;
}

export function getConversationRuntime(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): ConversationRuntime | null {
  return (
    listener.conversationRuntimes.get(
      getConversationRuntimeKey(agentId, conversationId),
    ) ?? null
  );
}

// Only in-flight notification lookups hold entries. A successful delete
// invalidates even a backend read that returns an older snapshot afterward.
const conversationLookups = new Map<
  string,
  { exists: Promise<boolean>; waiters: number }
>();

export function invalidateConversationLookup(id: string): void {
  conversationLookups.delete(id);
}

export async function withNotificationConversation(
  id: string,
  read: () => Promise<boolean>,
  deliver: () => void,
): Promise<void> {
  const lookup = conversationLookups.get(id) ?? { exists: read(), waiters: 0 };
  conversationLookups.set(id, lookup);
  lookup.waiters++;
  try {
    if ((await lookup.exists) && conversationLookups.get(id) === lookup)
      deliver();
  } finally {
    if (--lookup.waiters === 0 && conversationLookups.get(id) === lookup)
      conversationLookups.delete(id);
  }
}

const deletingConversations = new Set<string>();

export function isConversationDeleting(id?: string | null): boolean {
  return deletingConversations.has(normalizeConversationId(id));
}

export function reserveConversationDeletion(id: string): () => void {
  if (isConversationDeleting(id))
    throw new ConversationBusyError("Conversation deletion is in progress");
  deletingConversations.add(id);
  return () => deletingConversations.delete(id);
}

export function getOrCreateConversationRuntime(
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
): ConversationRuntime {
  if (isConversationDeleting(conversationId))
    throw new ConversationBusyError("Conversation deletion is in progress");
  return (
    getConversationRuntime(listener, agentId, conversationId) ??
    createConversationRuntime(listener, agentId, conversationId)
  );
}

export function clearRecoveredApprovalState(
  runtime: ConversationRuntime,
): void {
  runtime.recoveredApprovalState = null;
  evictConversationRuntimeIfIdle(runtime);
}

export function invalidateExternalToolNotifications(
  runtime: ConversationRuntime,
): void {
  const notificationEpochs =
    runtime.listener.externalToolNotificationEpochByConversation;
  const runtimeKey = getConversationRuntimeKey(
    runtime.agentId,
    runtime.conversationId,
  );
  notificationEpochs.set(
    runtimeKey,
    (notificationEpochs.get(runtimeKey) ?? 0) + 1,
  );
}

export function clearConversationRuntimeState(
  runtime: ConversationRuntime,
): void {
  invalidateExternalToolNotifications(runtime);
  runtime.turnLifecycle.reset("cancelled");
  releaseListenerTurnContext({
    runtime,
    agentId: runtime.agentId,
    conversationId: runtime.conversationId,
  });
  runtime.pendingApprovalBatchByToolCallId.clear();
  runtime.approvalMessageIdByToolCallId.clear();
  runtime.pendingInterruptedResults = null;
  runtime.pendingInterruptedContext = null;
  runtime.pendingInterruptedToolCallIds = null;
  runtime.pendingTerminalDeliveryCount = 0;
  runtime.expectedTeleportId = null;
  runtime.expectedTeleportExpiresAt = null;
  runtime.dequeuedClientMessageIdsByBatchId.clear();
  runtime.dequeuedInputIdentitiesByBatchId.clear();
  runtime.continuationEpoch += 1;
  runtime.pendingTurns = 0;
  runtime.queuePumpActive = false;
  runtime.queuePumpScheduled = false;
}

export function getRecoveredApprovalStateForScope(
  runtime: ListenerRuntime,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): RecoveredApprovalState | null {
  const scopedAgentId = resolveScopedAgentId(runtime, params);
  if (!scopedAgentId) {
    return null;
  }
  const scopedConversationId = resolveScopedConversationId(runtime, params);
  const conversationRuntime = getConversationRuntime(
    runtime,
    scopedAgentId,
    scopedConversationId,
  );
  const recovered = conversationRuntime?.recoveredApprovalState;
  if (!recovered) {
    return null;
  }
  return recovered.agentId === scopedAgentId &&
    recovered.conversationId === scopedConversationId
    ? recovered
    : null;
}

export function clearRecoveredApprovalStateForScope(
  runtime: ListenerRuntime,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): void {
  const scopedAgentId = resolveScopedAgentId(runtime, params);
  if (!scopedAgentId) {
    return;
  }
  const scopedConversationId = resolveScopedConversationId(runtime, params);
  const conversationRuntime = getConversationRuntime(
    runtime,
    scopedAgentId,
    scopedConversationId,
  );
  if (conversationRuntime?.recoveredApprovalState) {
    clearRecoveredApprovalState(conversationRuntime);
  }
}

export function clearRecoveredApprovalStateUnlessRetained(
  runtime: ConversationRuntime,
  retain: boolean,
): void {
  if (retain) return;
  clearRecoveredApprovalStateForScope(runtime.listener, {
    agent_id: runtime.agentId,
    conversation_id: runtime.conversationId,
  });
}

export function getPendingControlRequests(
  runtime: ListenerRuntime,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): PendingControlRequest[] {
  const scopedAgentId = resolveScopedAgentId(runtime, params);
  const scopedConversationId = resolveScopedConversationId(runtime, params);
  const conversationRuntime = getConversationRuntime(
    runtime,
    scopedAgentId,
    scopedConversationId,
  );
  const requests: PendingControlRequest[] = [];

  if (!conversationRuntime) {
    return requests;
  }

  for (const pending of new Set(
    conversationRuntime.pendingApprovalResolvers.values(),
  )) {
    const request = pending.controlRequest;
    if (!request) continue;
    requests.push({
      request_id: request.request_id,
      request: request.request,
    });
  }

  return requests;
}

export function hasInterruptedCacheForScope(
  runtime: ListenerRuntime,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): boolean {
  const scopedAgentId = resolveScopedAgentId(runtime, params);
  const scopedConversationId = resolveScopedConversationId(runtime, params);
  const conversationRuntime = getConversationRuntime(
    runtime,
    scopedAgentId,
    scopedConversationId,
  );
  if (!conversationRuntime) {
    return false;
  }

  const context = conversationRuntime.pendingInterruptedContext;
  if (
    context &&
    context.agentId === scopedAgentId &&
    context.conversationId === scopedConversationId &&
    context.continuationEpoch === conversationRuntime.continuationEpoch
  ) {
    return true;
  }

  return false;
}

export function getPendingControlRequestCount(
  runtime: ListenerRuntime,
  params?: {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): number {
  return getPendingControlRequests(runtime, params).length;
}
