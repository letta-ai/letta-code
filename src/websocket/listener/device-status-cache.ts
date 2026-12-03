import { isDeepStrictEqual } from "node:util";
import type { DeviceStatus } from "@/types/protocol_v2";
import type { ListenerTransport } from "./transport";

type DeviceStatusScope = {
  agent_id?: string | null;
  conversation_id?: string | null;
};

const lastDeviceStatusByTransport = new WeakMap<
  ListenerTransport,
  Map<string, DeviceStatus>
>();

export function invalidateDeviceStatus(
  transport: ListenerTransport,
  scope: DeviceStatusScope,
): void {
  lastDeviceStatusByTransport
    .get(transport)
    ?.delete(JSON.stringify([scope.agent_id, scope.conversation_id]));
}

export function recordDeviceStatus(
  transport: ListenerTransport,
  scope: DeviceStatusScope,
  status: DeviceStatus,
): void {
  shouldEmitDeviceStatus(transport, scope, status, true);
}

export function shouldEmitDeviceStatus(
  transport: ListenerTransport,
  scope: DeviceStatusScope,
  status: DeviceStatus,
  force = false,
): boolean {
  const cacheKey = JSON.stringify([scope.agent_id, scope.conversation_id]);
  let scopeCache = lastDeviceStatusByTransport.get(transport);
  if (!scopeCache) {
    scopeCache = new Map();
    lastDeviceStatusByTransport.set(transport, scopeCache);
  }
  if (!force && isDeepStrictEqual(scopeCache.get(cacheKey), status)) {
    return false;
  }
  scopeCache.set(cacheKey, structuredClone(status));
  return true;
}
