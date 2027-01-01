import { attachOriginatorIntentLog } from "@/agent/mcp-originator-authority";
import { sealStartupLogs } from "@/utils/startup-log-boundary";
import { completeInitialConnectionStartup } from "./connection-state-sync";
import {
  installExternalToolBridge,
  resendPendingExternalToolCallsForConnection,
} from "./external-tools";
import { startListenerPongHeartbeat } from "./heartbeat";
import { trackListenerError } from "./listener-task";
import { getActiveRuntime, safeEmitWsEvent } from "./runtime";
import { startListenerStartupDeadline } from "./startup-deadline";
import { logListenerTiming } from "./timing";
import { getListenerTransportKind, isListenerTransportOpen } from "./transport";
import type {
  ConnectedListenerOptions,
  ConnectedListenerRuntimeOptions,
  ListenerConnectionState,
  ListenerRuntime,
} from "./types";

export type StartupRecoveryOptions = ConnectedListenerRuntimeOptions;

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
    if (opts.originatorIntentLog) {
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
