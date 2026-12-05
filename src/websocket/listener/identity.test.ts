import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { MANAGED_CLOUD_RUNTIME_ENV } from "@/managed-cloud-runtime";
import {
  __listenerIdentityTestUtils,
  getSpawnerDeviceId,
  getSpawnerListenerInstanceId,
  isValidListenerInstanceId,
  LISTENER_INSTANCE_ID_ENV,
} from "./identity";

const originalEnv = process.env[LISTENER_INSTANCE_ID_ENV];
const originalDeviceId = process.env.LETTA_LISTENER_DEVICE_ID;
const originalManagedCloudRuntime = process.env[MANAGED_CLOUD_RUNTIME_ENV];

beforeEach(() => {
  __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
  delete process.env[LISTENER_INSTANCE_ID_ENV];
  delete process.env.LETTA_LISTENER_DEVICE_ID;
  delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
});

afterEach(() => {
  if (originalDeviceId === undefined)
    delete process.env.LETTA_LISTENER_DEVICE_ID;
  else process.env.LETTA_LISTENER_DEVICE_ID = originalDeviceId;
  __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
  if (originalEnv === undefined) {
    delete process.env[LISTENER_INSTANCE_ID_ENV];
  } else {
    process.env[LISTENER_INSTANCE_ID_ENV] = originalEnv;
  }
  if (originalManagedCloudRuntime === undefined) {
    delete process.env[MANAGED_CLOUD_RUNTIME_ENV];
  } else {
    process.env[MANAGED_CLOUD_RUNTIME_ENV] = originalManagedCloudRuntime;
  }
});

describe("getSpawnerListenerInstanceId", () => {
  test("manual registration does not inherit the parent device override", () => {
    expect(getSpawnerDeviceId()).toBeNull();
    process.env.LETTA_LISTENER_DEVICE_ID = "late-inherited-device";
    expect(getSpawnerDeviceId()).toBeNull();
  });

  test("rejects a corrupt assigned device rather than registering the CLI device", () => {
    process.env.LETTA_LISTENER_DEVICE_ID = "bad identity";
    expect(() => getSpawnerDeviceId()).toThrow("Invalid spawner device ID");
    expect(process.env.LETTA_LISTENER_DEVICE_ID).toBeUndefined();
  });

  test("derives an inheritable Cloud marker without leaking relay identity", () => {
    process.env[LISTENER_INSTANCE_ID_ENV] = "sandbox:sandbox-42";

    expect(getSpawnerListenerInstanceId()).toBe("sandbox:sandbox-42");
    expect(process.env[LISTENER_INSTANCE_ID_ENV]).toBeUndefined();
    expect(process.env[MANAGED_CLOUD_RUNTIME_ENV]).toBe("1");

    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `process.stdout.write(JSON.stringify({ marker: process.env.${MANAGED_CLOUD_RUNTIME_ENV}, identity: process.env.${LISTENER_INSTANCE_ID_ENV} }))`,
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ marker: "1" });
  });

  test("consumes invalid values instead of exposing them to descendants", () => {
    process.env[LISTENER_INSTANCE_ID_ENV] = "bad value with spaces!";

    expect(getSpawnerListenerInstanceId()).toBeNull();
    expect(process.env[LISTENER_INSTANCE_ID_ENV]).toBeUndefined();
    expect(getSpawnerListenerInstanceId()).toBeNull();
  });
});

describe("isValidListenerInstanceId", () => {
  test("rejects empty, oversized, and unsafe values", () => {
    expect(isValidListenerInstanceId("")).toBe(false);
    expect(isValidListenerInstanceId("has spaces")).toBe(false);
    expect(isValidListenerInstanceId(`x${"a".repeat(200)}`)).toBe(false);
    expect(isValidListenerInstanceId("-leading-dash")).toBe(false);
  });
});
