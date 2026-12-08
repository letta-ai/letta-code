import { expect, spyOn, test } from "bun:test";
import type { EnvironmentConnection } from "@/backend/api/environments";
import { runEnvironmentsSubcommand } from "./environments";

test("computers list reports a paused computer as offline even with a fresh heartbeat", async () => {
  const now = Date.now();
  const paused: EnvironmentConnection = {
    id: "env-1",
    deviceId: "device-1",
    connectionName: "workstation",
    connectionId: "conn-1",
    status: "paused",
    organizationId: "org-1",
    podId: "pod-1",
    connectedAt: now,
    lastHeartbeat: now,
    lastSeenAt: now,
    firstSeenAt: now,
  };
  const deps = {
    initializeSettings: async () => {},
    getDeviceId: () => "local-device",
    listEnvironments: async () => ({
      connections: [paused],
      hasNextPage: false,
    }),
  };
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runEnvironmentsSubcommand(["list"], deps)).toBe(0);
    expect(JSON.parse(log.mock.calls[0]?.[0])).toMatchObject({
      connections: [{ id: paused.id, status: "paused", isOnline: false }],
    });

    expect(
      await runEnvironmentsSubcommand(["list", "--online-only"], deps),
    ).toBe(0);
    expect(JSON.parse(log.mock.calls[1]?.[0]).connections).toEqual([]);
  } finally {
    log.mockRestore();
  }
});
