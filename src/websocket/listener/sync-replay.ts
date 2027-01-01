import { trackBoundaryError } from "@/telemetry/error-reporting";
import type { RuntimeScope } from "@/types/protocol_v2";
import { isDebugEnabled } from "@/utils/debug";
import { prepareScopeRead } from "@/websocket/listener/state/scoped-journal-read";
import { getOrCreateProcessTransport, inlineToolOwner } from "./connection";
import { replaySubscribedConnectionState } from "./connection-state-sync";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { usesSyncTurnRecovery } from "./identity";
import { recoverRecordedTurnForSync } from "./recover-recorded-turn";
import {
  type RecoveredContinuationDependencies,
  startRecoveredApprovalContinuation,
} from "./recovery";
import { syncRecoveryAuthority } from "./recovery-ownership";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { isSidebandOnlyScope } from "./runtime";
import { SingleFlight } from "./single-flight";
import type { ListenerTransport } from "./transport";
import { handleIncomingMessage } from "./turn";
import type { ListenerRuntime, SyncReplayOptions } from "./types";
import { scheduleListenerWarmupsAfterSync } from "./warmup";

const approvalRecovery = new SingleFlight<unknown>();

export async function replaySyncStateForRuntime(
  listenerRuntime: ListenerRuntime,
  socket: ListenerTransport,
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
  const managed = usesSyncTurnRecovery(listenerRuntime);
  const generation = listenerRuntime.connectionGeneration;
  const explicit =
    managed && opts?.resumeInterruptedTurn && opts.recoverApprovals !== false;
  const declined = opts?.externalTools
    ? "Inline external tools were not applied to a recovery lease"
    : "Interrupted turn recovery deferred";
  const isCurrent = () => {
    const current =
      connection &&
      connection.writer === socket &&
      (!managed || listenerRuntime.connectionGeneration === generation) &&
      listenerRuntime.connections.get(connection.id) === connection &&
      !connection.cancellation.signal.aborted;
    if ((explicit || opts?.externalTools) && !current)
      throw new Error(declined);
    return !connection || current;
  };
  if (!isCurrent()) return;
  const syncScopedRuntime = getOrCreateScopedRuntime(
    listenerRuntime,
    scope.agent_id,
    scope.conversation_id,
  );
  if (
    (explicit || opts?.externalTools) &&
    syncScopedRuntime.turnLifecycle.kind !== "idle"
  )
    throw new Error(declined);
  const readable = prepareScopeRead(listenerRuntime, syncScopedRuntime);
  if (readable) {
    await readable;
    if (!isCurrent()) return;
  }
  const replay = async () => {
    await replaySubscribedConnectionState(
      listenerRuntime,
      socket,
      syncScopedRuntime,
      scope,
      opts,
    );
    if (isCurrent())
      (opts?.scheduleWarmupsAfterSync ?? scheduleListenerWarmupsAfterSync)(
        listenerRuntime,
        scope,
      );
  };
  const recoverFn =
    opts?.recoverApprovalStateForSync ?? recoverApprovalStateForSync;
  const resumeInterruptedTurn = opts?.resumeInterruptedTurn === true;
  const sideband = isSidebandOnlyScope(listenerRuntime, syncScopedRuntime.key);
  let syncAuthority: ReturnType<typeof syncRecoveryAuthority> | undefined;
  if (explicit) {
    if (
      !connection ||
      connection.id !== listenerRuntime.connectionId ||
      !generation ||
      sideband
    )
      throw new Error(declined);
    const barrier = Promise.withResolvers<boolean>();
    try {
      const result = await recoverRecordedTurnForSync(
        syncScopedRuntime,
        {
          connection,
          generation,
          externalTools: opts.externalTools,
          replayReady: barrier.promise,
        },
        opts.processIncomingMessage,
      );
      if (!isCurrent()) return;
      if (result === "recovered") {
        await replay();
        barrier.resolve(true);
        return;
      }
      if (result !== "absent") throw new Error(declined);
    } finally {
      barrier.resolve(false);
    }
    syncAuthority = syncRecoveryAuthority(connection, generation);
  }
  let canRecover = (!managed || !!syncAuthority) && !sideband;
  if (canRecover && (opts?.recoverApprovals ?? true)) {
    try {
      const result = await approvalRecovery.run(
        syncScopedRuntime,
        JSON.stringify([generation, resumeInterruptedTurn]),
        () =>
          recoverFn(syncScopedRuntime, scope, undefined, {
            resumeInterruptedTurn,
          }),
      );
      if (managed && result === "deferred") canRecover = false;
    } catch (error) {
      if (managed) canRecover = false;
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
    const leaseReady = Promise.withResolvers<boolean>();
    const leaseBarrier = Promise.withResolvers<void>();
    const recovery = startRecoveredApprovalContinuation(
      syncScopedRuntime,
      getOrCreateProcessTransport(listenerRuntime),
      opts?.processIncomingMessage ?? handleIncomingMessage,
      {
        onStatusChange: opts?.onStatusChange,
        connectionId: opts?.connectionId,
        externalTools: opts?.externalTools,
        inlineToolOwner: inlineToolOwner(listenerRuntime, opts?.connectionId),
        dependencies: opts?.recoveredContinuationDependencies,
        syncAuthority,
        onLeaseAcquired: () => {
          leaseReady.resolve(true);
          return leaseBarrier.promise;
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
    void recovery.finally(() => leaseReady.resolve(false)).catch(() => {});
    const acquired = await leaseReady.promise;
    try {
      if (!isCurrent()) return;
      if (opts?.externalTools && !acquired) throw new Error(declined);
      await replay();
    } finally {
      leaseBarrier.resolve();
    }
  } else {
    if (opts?.externalTools) throw new Error(declined);
    await replay();
  }
}
