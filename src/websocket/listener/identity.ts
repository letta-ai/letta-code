import { markManagedCloudRuntimeFromListenerIdentity } from "@/managed-cloud-runtime";
import type { ListenerRuntime } from "./types";

export const PROCESS_BOOT_ID = crypto.randomUUID();

export const LISTENER_INSTANCE_ID_ENV = "LETTA_LISTENER_INSTANCE_ID";

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

const CLIENT_APP_VERSION_PATTERN =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;

export function isValidListenerInstanceId(value: string): boolean {
  return INSTANCE_ID_PATTERN.test(value);
}

let cachedSpawnerListenerInstanceId: string | null | undefined;
let cachedSpawnerDeviceId: string | null | undefined;
let cachedClientAppVersion: string | null | undefined;

export function getClientAppVersion(): string | null {
  if (cachedClientAppVersion !== undefined) return cachedClientAppVersion;
  const value = process.env.LETTA_CLIENT_APP_VERSION?.trim();
  delete process.env.LETTA_CLIENT_APP_VERSION;
  cachedClientAppVersion =
    value && value.length <= 64 && CLIENT_APP_VERSION_PATTERN.test(value)
      ? value
      : null;
  return cachedClientAppVersion;
}

export function getSpawnerDeviceId(): string | null {
  if (cachedSpawnerDeviceId !== undefined) return cachedSpawnerDeviceId;
  const value = process.env.LETTA_LISTENER_DEVICE_ID;
  delete process.env.LETTA_LISTENER_DEVICE_ID;
  if (value && !isValidListenerInstanceId(value)) {
    throw new Error("Invalid spawner device ID");
  }
  cachedSpawnerDeviceId = value || null;
  return cachedSpawnerDeviceId;
}

export function getSpawnerListenerInstanceId(): string | null {
  if (cachedSpawnerListenerInstanceId !== undefined) {
    return cachedSpawnerListenerInstanceId;
  }

  const value = process.env[LISTENER_INSTANCE_ID_ENV];
  delete process.env[LISTENER_INSTANCE_ID_ENV];
  cachedSpawnerListenerInstanceId =
    value && isValidListenerInstanceId(value) ? value : null;
  if (cachedSpawnerListenerInstanceId) {
    markManagedCloudRuntimeFromListenerIdentity(
      cachedSpawnerListenerInstanceId,
    );
  }
  return cachedSpawnerListenerInstanceId;
}

export function supportsTurnRecoveryOwner(
  listener: ListenerRuntime | null,
): boolean {
  return (
    !!listener?.connectionGeneration &&
    listener.connectionId?.startsWith("conn-") === true
  );
}

export const __listenerIdentityTestUtils = {
  resetCachedSpawnerIdentity() {
    cachedSpawnerListenerInstanceId = undefined;
    cachedSpawnerDeviceId = undefined;
    cachedClientAppVersion = undefined;
  },
};
