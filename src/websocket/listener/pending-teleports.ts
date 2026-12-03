import { GroupedMap } from "@/utils/grouped-map";
import type { ListenerRuntime, PendingTeleport } from "./types";

export function getPendingTeleports(
  runtime: ListenerRuntime,
): Map<string, PendingTeleport> {
  runtime.pendingTeleports ??= new GroupedMap<string, PendingTeleport>((p) => [
    JSON.stringify([p.agentId, p.conversationId]),
  ]);
  return runtime.pendingTeleports;
}
export function pendingTeleportKey(
  agentId: string,
  conversationId: string,
  teleportId: string,
): string {
  return JSON.stringify([agentId, conversationId, teleportId]);
}
function teleportsForScope(
  runtime: ListenerRuntime,
  agentId: string,
  conversationId: string,
): Iterable<[string, PendingTeleport]> {
  const pending = runtime.pendingTeleports;
  if (!pending) return [];
  if (pending instanceof GroupedMap)
    return pending.group(JSON.stringify([agentId, conversationId])).entries();
  return pending;
}

export function findPendingTeleportForRuntime(
  runtime: ListenerRuntime,
  agentId: string,
  conversationId: string,
): PendingTeleport | null {
  for (const [, pending] of teleportsForScope(
    runtime,
    agentId,
    conversationId,
  )) {
    if (
      pending.agentId === agentId &&
      pending.conversationId === conversationId &&
      pending.readyAt === undefined
    ) {
      return pending;
    }
  }
  return null;
}
export function isRuntimeTeleportPending(
  runtime: ListenerRuntime,
  agentId: string | null,
  conversationId: string,
): boolean {
  if (!agentId) return false;
  for (const [, pending] of teleportsForScope(
    runtime,
    agentId,
    conversationId,
  )) {
    if (
      !pending.error &&
      pending.agentId === agentId &&
      pending.conversationId === conversationId
    )
      return true;
  }
  return false;
}
export function clearPriorReadyTeleports(params: {
  listener: ListenerRuntime;
  agentId: string;
  conversationId: string;
  currentTeleportId: string;
}): void {
  const pendingTeleports = params.listener.pendingTeleports;
  if (!pendingTeleports) return;
  for (const [key, pending] of teleportsForScope(
    params.listener,
    params.agentId,
    params.conversationId,
  )) {
    if (
      pending.teleportId === params.currentTeleportId ||
      pending.readyAt === undefined
    ) {
      continue;
    }
    if (
      pending.agentId === params.agentId &&
      pending.conversationId === params.conversationId
    ) {
      pendingTeleports.delete(key);
    }
  }
}
