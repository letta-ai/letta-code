import type WebSocket from "ws";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import type { RuntimeScope } from "@/types/protocol_v2";
import { isDebugEnabled } from "@/utils/debug";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import { getOrCreateProcessTransport } from "./connection";
import { replaySubscribedConnectionState } from "./connection-state-sync";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  type RecoveredContinuationDependencies,
  startRecoveredApprovalContinuation,
} from "./recovery";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { isSidebandOnlyScope } from "./runtime";
import { SingleFlight } from "./single-flight";
import { handleIncomingMessage } from "./turn";
import type { ListenerRuntime, SyncReplayOptions } from "./types";
import { scheduleListenerWarmupsAfterSync } from "./warmup";

const approvalRecovery = new SingleFlight<unknown>();

export async function replaySyncStateForRuntime(
  listenerRuntime: ListenerRuntime,
  socket: WebSocket,
  scope: RuntimeScope<string | null>,
  opts?: SyncReplayOptions & {
    recoverApprovalStateForSync?: (
      ...args: Parameters<typeof recoverApprovalStateForSync>
    ) => Promise<unknown>;
    processIncomingMessage?: typeof handleIncomingMessage;
    recoveredContinuationDependencies?: RecoveredContinuationDependencies;
    scheduleWarmupsAfterSync?: (
      runtime: ListenerRuntime,
      scope: RuntimeScope<string | null>,
    ) => void;
  },
): Promise<void> {
  const connection = opts?.connectionId
    ? listenerRuntime.connections.get(opts.connectionId)
    : undefined;
  const isCurrent = () =>
    !connection ||
    (connection.writer === socket &&
      listenerRuntime.connections.get(connection.id) === connection &&
      !connection.cancellation.signal.aborted);
  if (!isCurrent()) return;
  const syncScopedRuntime = getOrCreateScopedRuntime(
    listenerRuntime,
    scope.agent_id,
    scope.conversation_id,
  );
  const readable = prepareScopeRead(listenerRuntime, syncScopedRuntime);
  if (readable) {
    await readable;
    if (!isCurrent()) return;
  }
  const recoverFn =
    opts?.recoverApprovalStateForSync ?? recoverApprovalStateForSync;
  const canRecover = !isSidebandOnlyScope(
    listenerRuntime,
    syncScopedRuntime.key,
  );
  if (canRecover && (opts?.recoverApprovals ?? true)) {
    try {
      const resumeInterruptedTurn = opts?.resumeInterruptedTurn === true;
      const generation = listenerRuntime.connectionGeneration;
      await approvalRecovery.run(
        syncScopedRuntime,
        JSON.stringify([generation, resumeInterruptedTurn]),
        () =>
          recoverFn(syncScopedRuntime, scope, undefined, {
            resumeInterruptedTurn,
          }),
      );
    } catch (error) {
      trackBoundaryError({
        errorType: "listener_sync_recovery_failed",
        error,
        context: "listener_sync_recovery",
      });
      if (isDebugEnabled()) {
        console.warn("[Listen] Sync approval recovery failed:", error);
      }
    }
  }

  if (!isCurrent()) return;
  if (
    canRecover &&
    syncScopedRuntime.recoveredApprovalState &&
    (syncScopedRuntime.recoveredApprovalState.autoDecisions?.length ?? 0) > 0
  ) {
    let signalLeaseReady!: () => void;
    let releaseLeaseBarrier!: () => void;
    const leaseReady = new Promise<void>((resolve) => {
      signalLeaseReady = resolve;
    });
    const leaseBarrier = new Promise<void>((resolve) => {
      releaseLeaseBarrier = resolve;
    });
    const recovery = startRecoveredApprovalContinuation(
      syncScopedRuntime,
      getOrCreateProcessTransport(listenerRuntime),
      opts?.processIncomingMessage ?? handleIncomingMessage,
      {
        onStatusChange: opts?.onStatusChange,
        connectionId: opts?.connectionId,
        externalTools: opts?.externalTools,
        dependencies: opts?.recoveredContinuationDependencies,
        onLeaseAcquired: () => {
          signalLeaseReady();
          return leaseBarrier;
        },
      },
    );
    void recovery.catch((error) => {
      trackBoundaryError({
        errorType: "listener_startup_approval_recovery_failed",
        error,
        context: "listener_startup_approval_recovery",
      });
      if (isDebugEnabled()) {
        console.error("[Listen] startup approval recovery failed:", error);
      }
    });
    void recovery.finally(signalLeaseReady).catch(() => {});
    await leaseReady;
    try {
      if (!isCurrent()) return;
      await replaySubscribedConnectionState(
        listenerRuntime,
        socket,
        syncScopedRuntime,
        scope,
        opts,
      );
    } finally {
      releaseLeaseBarrier();
    }
  } else {
    await replaySubscribedConnectionState(
      listenerRuntime,
      socket,
      syncScopedRuntime,
      scope,
      opts,
    );
  }

  if (isCurrent())
    (opts?.scheduleWarmupsAfterSync ?? scheduleListenerWarmupsAfterSync)(
      listenerRuntime,
      scope,
    );
}
