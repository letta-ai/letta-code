import { isDeepStrictEqual } from "node:util";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import type { RuntimeScope } from "@/types/protocol_v2";
import { openConnectionInputJournal } from "@/websocket/listener/state/input-journal-runtime";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import { replayPendingApprovalRequestsToConnection } from "./approval";
import {
  findListenerConnectionByTransport,
  markListenerConnectionInitialized,
  TO_SUBSCRIBERS,
  toListenerConnection,
} from "./connection";
import { connectionOwners } from "./connection-owners";
import { listenerWorkBudget } from "./fifo-time-slice";
import {
  emitDeviceStatusUpdate,
  emitDeviceStatusUpdateIfChanged,
  emitLoopStatusUpdate,
  emitSubagentStateUpdate,
  readDeviceGitContext,
  refreshDeviceGitContext,
} from "./protocol-outbound";
import { emitQueueUpdate } from "./queue-update-outbound";
import { getActiveRuntime } from "./runtime";
import type { RuntimeCarrier } from "./scope";
import type { ListenerTransport } from "./transport";
import { replayPendingTurnFinishedToConnection } from "./turn-finished-replay";
import type {
  ConversationRuntime,
  ListenerConnectionState,
  ListenerMessageRouting,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

function* subscribedRuntimes(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
) {
  for (const key of connection.subscriptions) {
    const scoped = runtime.conversationRuntimes.get(key);
    if (scoped) yield scoped;
  }
}

const MAX_ACTIVE_GIT_REFRESHES = 4;
const gitRefreshQueues = new WeakMap<
  ListenerRuntime,
  { active: number; pending: Set<() => Promise<void>> }
>();

async function enqueueGitRefresh(
  listener: ListenerRuntime,
  refresh: () => Promise<void>,
): Promise<void> {
  let queue = gitRefreshQueues.get(listener);
  if (!queue) {
    queue = { active: 0, pending: new Set() };
    gitRefreshQueues.set(listener, queue);
  }
  queue.pending.add(refresh);
  if (queue.active >= MAX_ACTIVE_GIT_REFRESHES) return;
  queue.active++;
  try {
    for (const task of queue.pending) {
      queue.pending.delete(task);
      try {
        await task();
      } catch (error) {
        trackBoundaryError({
          errorType: "listener_git_context_refresh_failed",
          error,
          context: "listener_state_replay",
        });
      }
    }
  } finally {
    queue.active--;
  }
}

function refreshAfterState(
  runtime: ConversationRuntime,
  scope: RuntimeScope<string | null>,
  isCurrent: () => boolean,
  emit: () => void,
  refresh = refreshDeviceGitContext,
): void {
  const before = readDeviceGitContext(runtime, scope);
  void enqueueGitRefresh(runtime.listener, async () => {
    if (!isCurrent()) return;
    await refresh(runtime, scope);
    if (
      isCurrent() &&
      !isDeepStrictEqual(readDeviceGitContext(runtime, scope), before)
    )
      emit();
  });
}

export async function emitInitialConnectionState(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
  transport: ListenerTransport,
  options: {
    emitInitialState?: boolean;
    refreshGitContext?: typeof refreshDeviceGitContext;
  } = {},
): Promise<boolean> {
  const isCurrent = (): boolean =>
    runtime.connections.get(connection.id) === connection &&
    connection.writer === transport &&
    !connection.cancellation.signal.aborted;

  if (options.emitInitialState === false) return isCurrent();
  if (!isCurrent()) return false;
  const routing = toListenerConnection(connection.id);
  if (runtime.conversationRuntimes.size === 0) {
    emitLoopStatusUpdate(transport, runtime, undefined, routing);
    return isCurrent();
  }

  const initial = connection.subscriptions.size
    ? subscribedRuntimes(runtime, connection)
    : runtime.conversationRuntimes.values();
  for (const conversationRuntime of initial) {
    const scope = {
      agent_id: conversationRuntime.agentId,
      conversation_id: conversationRuntime.conversationId,
    };
    if (!isCurrent()) return false;
    emitDeviceStatusUpdate(transport, conversationRuntime, scope, routing);
    emitLoopStatusUpdate(transport, conversationRuntime, scope, routing);
    refreshAfterState(
      conversationRuntime,
      scope,
      isCurrent,
      () =>
        emitDeviceStatusUpdate(transport, conversationRuntime, scope, routing),
      options.refreshGitContext,
    );
  }
  return true;
}

export async function completeInitialConnectionStartup(
  listener: ListenerRuntime,
  connection: ListenerConnectionState,
  transport: ListenerTransport,
  options: Pick<StartListenerOptions, "connectionId" | "onConnected">,
  startupOptions: {
    emitInitialState?: boolean;
    updateReconnectState?: boolean;
    refreshGitContext?: typeof refreshDeviceGitContext;
  },
): Promise<boolean> {
  const isCurrent = (): boolean =>
    listener === getActiveRuntime() &&
    !listener.intentionallyClosed &&
    listener.connections.get(options.connectionId) === connection;

  await options.onConnected(options.connectionId);
  if (!isCurrent()) return false;
  const opening = openConnectionInputJournal(listener, connection);
  if (opening && (!(await opening) || !isCurrent())) return false;
  if (
    !(await emitInitialConnectionState(listener, connection, transport, {
      emitInitialState: startupOptions.emitInitialState,
      refreshGitContext: startupOptions.refreshGitContext,
    }))
  ) {
    return false;
  }
  if (!isCurrent()) return false;
  const approvalScopes =
    startupOptions.emitInitialState === false || connection.subscriptions.size
      ? subscribedRuntimes(listener, connection)
      : connectionOwners(listener).pendingApprovals;
  for (const runtime of approvalScopes) {
    replayPendingApprovalRequestsToConnection(
      runtime,
      options.connectionId,
      connection,
    );
  }
  if (!isCurrent()) return false;
  if (startupOptions.updateReconnectState) {
    listener.everConnected = true;
  }
  markListenerConnectionInitialized(listener, options.connectionId, connection);
  if (!isCurrent() || !connection.initialized) return false;
  for (const runtime of subscribedRuntimes(listener, connection)) {
    replayPendingTurnFinishedToConnection(
      transport,
      runtime,
      options.connectionId,
    );
  }
  return isCurrent() && connection.initialized;
}

export async function replaySubscribedConnectionState(
  listener: ListenerRuntime,
  transport: ListenerTransport,
  runtime: ConversationRuntime,
  scope: RuntimeScope<string | null>,
  options: {
    forceDeviceStatus?: boolean;
    refreshGitContext?: typeof refreshDeviceGitContext;
  } = {},
): Promise<void> {
  const connection = findListenerConnectionByTransport(listener, transport);
  const isCurrent = (): boolean =>
    !connection ||
    (listener.connections.get(connection.id) === connection &&
      (connection.writer === transport ||
        connection.streamWriter === transport) &&
      !connection.cancellation.signal.aborted);
  if (!isCurrent()) return;
  // One scoped replay emits several frames. Spread bursts before reading the
  // scope so a delayed reply still observes its current durability fence.
  const nextSlice = listenerWorkBudget.enter();
  if (nextSlice) {
    await nextSlice;
    if (!isCurrent()) return;
  }
  const gate = prepareScopeRead(listener, runtime);
  if (gate) {
    await gate;
    if (!isCurrent()) return;
  }
  if (connection) {
    if (
      listener.acceptedInputDispositionLedger?.journal?.needsPromotion(
        runtime.key,
      )
    )
      listener.promotePreparedInputTerminals?.({
        agentId: runtime.agentId,
        conversationId: runtime.conversationId,
      });
    replayPendingApprovalRequestsToConnection(
      runtime,
      connection.id,
      connection,
    );
    if (!isCurrent()) return;
    replayPendingTurnFinishedToConnection(transport, runtime, connection.id);
    if (!isCurrent()) return;
  }
  emitStateSync(transport, listener, scope, {
    forceDeviceStatus: options.forceDeviceStatus,
    ...(connection ? { routing: toListenerConnection(connection.id) } : {}),
  });
  refreshAfterState(
    runtime,
    scope,
    isCurrent,
    () =>
      emitDeviceStatusUpdate(
        transport,
        runtime,
        scope,
        connection ? toListenerConnection(connection.id) : undefined,
      ),
    options.refreshGitContext,
  );
}

export function emitStateSync(
  socket: ListenerTransport,
  runtime: RuntimeCarrier,
  scope: RuntimeScope<string | null>,
  options?: {
    forceDeviceStatus?: boolean;
    routing?: ListenerMessageRouting;
  },
): void {
  const routing = options?.routing ?? TO_SUBSCRIBERS;
  emitDeviceStatusUpdateIfChanged(
    socket,
    runtime,
    scope,
    options?.forceDeviceStatus ? { force: true } : undefined,
    routing,
  );

  emitLoopStatusUpdate(socket, runtime, scope, routing);
  emitQueueUpdate(socket, runtime, scope, routing);
  emitSubagentStateUpdate(socket, runtime, scope, routing);
}
