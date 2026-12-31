import { attachOriginatorIntentLog } from "@/agent/mcp-originator-authority";
import { sealStartupLogs } from "@/utils/startup-log-boundary";
import { completeInitialConnectionStartup } from "./connection-state-sync";
import {
  promotePreparedInputTerminalsSafely,
  restoreDurableQueuedInputs,
} from "./conversation-runtime";
import {
  installExternalToolBridge,
  resendPendingExternalToolCallsForConnection,
} from "./external-tools";
import { startListenerPongHeartbeat } from "./heartbeat";
import { usesSyncTurnRecovery } from "./identity";
import { trackListenerError } from "./listener-task";
import {
  recoverRecordedTurns,
  scheduleRecordedTurnRecovery,
} from "./recover-recorded-turn";
import { getActiveRuntime, safeEmitWsEvent } from "./runtime";
import { startListenerStartupDeadline } from "./startup-deadline";
import { logListenerTiming } from "./timing";
import { getListenerTransportKind, isListenerTransportOpen } from "./transport";
import { sweepExpiredTurnFinished } from "./turn-finished-replay";
import type {
  ConnectedListenerOptions,
  ConnectedListenerRuntimeOptions,
  ListenerConnectionState,
  ListenerRuntime,
} from "./types";

type Discovery = { flight?: Promise<void>; anchor: ListenerConnectionState };
const coldRestored = new WeakSet<ListenerRuntime>();
const discovery = new WeakMap<ListenerRuntime, Discovery>();

function startConnectionRecovery(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
  recover = recoverRecordedTurns,
  restore: () => void,
  report: (error: unknown) => void,
): void {
  const restoreInputs = () => {
    const journal = runtime.acceptedInputDispositionLedger?.journal;
    if (journal && coldRestored.has(runtime)) return;
    for (const scope of journal?.preparedScopes ?? [])
      runtime.promotePreparedInputTerminals?.(scope);
    restore();
    if (journal) coldRestored.add(runtime);
  };
  if (usesSyncTurnRecovery(runtime)) {
    runtime.scheduleRecordedRecovery = undefined;
    restoreInputs();
    return;
  }
  runtime.scheduleRecordedRecovery = (scope) => {
    if (!scope || !runtime.acceptedInputDispositionLedger?.journal) {
      scheduleRecordedTurnRecovery(runtime, recover);
      return;
    }
    setImmediate(() => {
      if (getActiveRuntime() === runtime && !runtime.intentionallyClosed)
        void recover(runtime, {}, scope).catch(report);
    });
  };
  let state = discovery.get(runtime);
  const primary = runtime.connectionId === connection.id;
  if (
    !state ||
    state.anchor.cancellation.signal.aborted ||
    (primary && state.anchor !== connection)
  ) {
    const started: Discovery = { anchor: connection };
    state = started;
    discovery.set(runtime, state);
    const flight = new Promise<void>((resolve) => setImmediate(resolve)).then(
      () => {
        const isCurrent = () =>
          !runtime.intentionallyClosed &&
          discovery.get(runtime) === started &&
          runtime.connections.size > 0;
        if (!isCurrent()) return;
        if (!runtime.acceptedInputDispositionLedger?.journal)
          void sweepExpiredTurnFinished(undefined, isCurrent).catch(report);
        return recover(runtime);
      },
    );
    state.flight = flight
      .catch((error) => {
        report(error);
        scheduleRecordedTurnRecovery(runtime, recover);
      })
      .finally(() => {
        started.flight = undefined;
      });
    restoreInputs();
  }
  const background = state.flight;
  if (!background) return;
  connection.prepareIngressScope = (scope) =>
    scope
      ? () =>
          recover(
            runtime,
            {},
            { agentId: scope.agent_id, conversationId: scope.conversation_id },
          )
      : undefined;
  void background.finally(() => {
    connection.prepareIngressScope = undefined;
  });
}

export type StartupRecoveryOptions = ConnectedListenerRuntimeOptions & {
  recoverRecordedWork?: typeof recoverRecordedTurns;
  restoreDurableQueuedInputs?: typeof restoreDurableQueuedInputs;
};

export async function restoreConnectionStartup(
  runtime: ListenerRuntime,
  startupConnection: ListenerConnectionState,
  opts: ConnectedListenerOptions,
  options: StartupRecoveryOptions,
): Promise<boolean> {
  const wsOpenedAt = Math.round(performance.now());
  const transport = startupConnection.writer;
  sealStartupLogs();
  installExternalToolBridge(runtime);
  safeEmitWsEvent("recv", "lifecycle", {
    type:
      getListenerTransportKind(transport) === "websocket"
        ? "_ws_open"
        : "_local_open",
  });
  runtime.promotePreparedInputTerminals = (scope) =>
    promotePreparedInputTerminalsSafely(runtime, scope);
  const restoreQueuedInputs =
    options.restoreDurableQueuedInputs ?? restoreDurableQueuedInputs;
  runtime.restoreDurableQueuedInputs = (scope) =>
    runtime === getActiveRuntime() && !runtime.intentionallyClosed
      ? restoreQueuedInputs(runtime, undefined, undefined, { scope })
      : 0;
  const isExactOpenConnection = (): boolean =>
    runtime === getActiveRuntime() &&
    runtime.connections.get(startupConnection.id) === startupConnection &&
    !startupConnection.cancellation.signal.aborted &&
    isListenerTransportOpen(startupConnection.writer);
  if (options.startHeartbeat !== false) {
    startListenerPongHeartbeat(runtime, transport, trackListenerError);
  }
  const heartbeat =
    options.startHeartbeat !== false && runtime.heartbeatInterval;
  const clearStartupDeadline = startListenerStartupDeadline(
    runtime,
    transport,
    opts,
    options.startStartupDeadline,
  );
  let startupComplete = false;
  try {
    if (
      opts.originatorIntentLog &&
      !runtime.acceptedInputDispositionLedger?.journal
    ) {
      await attachOriginatorIntentLog(opts.originatorIntentLog);
      if (!isExactOpenConnection()) return false;
    }
    if (
      !(await completeInitialConnectionStartup(
        runtime,
        startupConnection,
        transport,
        opts,
        options,
      ))
    )
      return false;
    if (options.startProcessServices !== false) {
      startConnectionRecovery(
        runtime,
        startupConnection,
        options.recoverRecordedWork,
        () => restoreQueuedInputs(runtime),
        (error) =>
          trackListenerError(
            "listener_recorded_recovery_failed",
            error,
            "listener_startup",
          ),
      );
      if (!isExactOpenConnection()) return false;
    }
    if (options.activateIngress && !(await options.activateIngress()))
      return false;
    if (!isExactOpenConnection()) return false;
    startupConnection.ingressReady = true;
    await opts.onConnectionReady?.(startupConnection);
    if (!isExactOpenConnection() || !startupConnection.ingressReady)
      return false;
    resendPendingExternalToolCallsForConnection(runtime, startupConnection);
    startupComplete = true;
  } finally {
    clearStartupDeadline();
    if (!startupComplete && heartbeat) {
      clearInterval(heartbeat);
      if (runtime.heartbeatInterval === heartbeat)
        runtime.heartbeatInterval = null;
    }
  }
  if (options.updateReconnectState) {
    runtime.hasSuccessfulConnection = true;
  }
  const boot = opts.bootTiming;
  if (boot && !boot.reported) {
    boot.reported = true;
    const readyAt = Math.round(performance.now());
    logListenerTiming(opts.onLog, {
      event: "listener_boot",
      connection_id: startupConnection.id,
      process_to_register_ms: boot.registerStartedAt,
      register_ms: boot.registeredAt - boot.registerStartedAt,
      ws_open_ms: wsOpenedAt - boot.registeredAt,
      startup_recovery_ms: readyAt - wsOpenedAt,
      total_boot_ms: readyAt,
    });
  }
  return true;
}
