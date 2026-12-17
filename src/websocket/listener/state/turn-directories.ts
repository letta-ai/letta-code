import { join } from "node:path";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import {
  listenerStateScope,
  listenerStateServerUrl,
  scopedStateHash,
  scopedStateName,
} from "@/websocket/listener/state/listener-state-scope";
import type { ListenerRuntime } from "@/websocket/listener/types";

export function usesDurableTurns(runtime: ListenerRuntime): boolean {
  return (
    !!runtime.acceptedInputDispositionLedger?.journal ||
    runtime.connectionId?.startsWith("conn-") === true
  );
}

export function defaultInterruptedTurnDirectory(
  serverUrl = listenerStateServerUrl(),
  configRoot = resolveGlobalConfigDir(),
  scope = listenerStateScope(),
): string {
  return join(configRoot, "listener-state", scopedStateHash(serverUrl, scope));
}

export function defaultTurnFinishedDirectory(
  serverUrl = listenerStateServerUrl(),
  configRoot = resolveGlobalConfigDir(),
  scope = listenerStateScope(),
): string {
  return join(
    configRoot,
    "listener-terminal-state",
    scopedStateName(serverUrl, scope),
  );
}
