import {
  CLOUD_SANDBOX_LISTENER_PREFIX,
  markManagedCloudRuntimeFromListenerIdentity,
} from "@/managed-cloud-runtime";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";
import type { ListenerRuntime } from "./types";

export const LISTENER_INSTANCE_ID_ENV = "LETTA_LISTENER_INSTANCE_ID";

const INSTANCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

const CLIENT_APP_VERSION_PATTERN =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;

export function isValidListenerInstanceId(value: string): boolean {
  return INSTANCE_ID_PATTERN.test(value);
}

let cachedSpawnerListenerInstanceId: string | null | undefined;
let syncTurnRecovery = false;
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
  syncTurnRecovery =
    process.env.LETTA_LISTENER_TURN_RECOVERY === "sync" &&
    cachedSpawnerListenerInstanceId?.startsWith(
      CLOUD_SANDBOX_LISTENER_PREFIX,
    ) === true;
  delete process.env.LETTA_LISTENER_TURN_RECOVERY;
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
    !!listener?.acceptedInputDispositionLedger?.journal &&
    !!listener.connectionGeneration &&
    listener.connectionId?.startsWith("conn-") === true
  );
}

export function usesSyncTurnRecovery(
  listener: ListenerRuntime | null,
  record?: InterruptedTurnRecord | null,
): boolean {
  const marker = record?.recoveryClaimCompletion;
  const owner = marker?.independentSuccessor
    ? marker.effectRecoveryOwner
    : record?.recoveryOwner;
  if (owner !== undefined) return owner === "sync";
  return (
    syncTurnRecovery &&
    !!listener?.acceptedInputDispositionLedger.journal &&
    listener.connectionId?.startsWith("conn-") === true
  );
}

export const __listenerIdentityTestUtils = {
  resetCachedSpawnerIdentity() {
    cachedSpawnerListenerInstanceId = undefined;
    cachedSpawnerDeviceId = undefined;
    syncTurnRecovery = false;
    cachedClientAppVersion = undefined;
  },
};
