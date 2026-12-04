import { createHash } from "node:crypto";
import { join } from "node:path";
import { getServerUrl } from "@/backend/api/server-url";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import type { ListenerRuntime } from "@/websocket/listener/types";

export function usesDurableTurns(runtime: ListenerRuntime): boolean {
  return (
    !!runtime.acceptedInputDispositionLedger?.journal ||
    runtime.connectionId?.startsWith("conn-") === true
  );
}

function listenerServerUrl(): string {
  let serverUrl: string;
  try {
    serverUrl = getServerUrl();
  } catch {
    serverUrl = process.env.LETTA_BASE_URL ?? "uninitialized";
  }
  return serverUrl;
}

export function defaultInterruptedTurnDirectory(
  serverUrl = listenerServerUrl(),
  configRoot = resolveGlobalConfigDir(),
): string {
  return join(
    configRoot,
    "listener-state",
    createHash("sha256").update(serverUrl).digest("hex").slice(0, 24),
  );
}

export function defaultTurnFinishedDirectory(
  serverUrl = listenerServerUrl(),
  configRoot = resolveGlobalConfigDir(),
): string {
  return join(
    configRoot,
    "listener-terminal-state",
    Buffer.from(serverUrl).toString("base64url"),
  );
}
