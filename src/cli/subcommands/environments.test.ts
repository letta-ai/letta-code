import { expect, spyOn, test } from "bun:test";
import type { EnvironmentConnection } from "@/backend/api/environments";
import { runEnvironmentsSubcommand } from "./environments";

test("computers list shows only online and paused computers and supports legacy responses", async () => {
  const now = Date.now();
  const online: EnvironmentConnection = {
    id: "env-1",
    deviceId: "device-1",
    connectionName: "workstation",
    connectionId: "conn-1",
    status: "online",
    organizationId: "org-1",
    podId: "pod-1",
    connectedAt: now,
    lastHeartbeat: now,
    lastSeenAt: now,
    firstSeenAt: now,
  };
  const connections: EnvironmentConnection[] = [
    online,
    { ...online, id: "env-2", status: "paused" },
    { ...online, id: "env-3", status: "offline" },
    { ...online, id: "env-4", status: undefined },
    {
      ...online,
      id: "env-5",
      status: undefined,
      lastHeartbeat: now - 120_000,
    },
    {
      ...online,
      id: "env-6",
      status: undefined,
      connectionId: null,
      lastHeartbeat: null,
    },
  ];
  const deps = {
    initializeSettings: async () => {},
    getDeviceId: () => "local-device",
    listEnvironments: async () => ({
      connections,
      hasNextPage: true,
    }),
  };
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await runEnvironmentsSubcommand(["list"], deps)).toBe(0);
    const all = JSON.parse(log.mock.calls[0]?.[0]);
    expect(all.connections).toHaveLength(3);
    expect(all).toMatchObject({
      nextCursor: "env-6",
      connections: [
        { id: "env-1", status: "online", isOnline: true },
        { id: "env-2", status: "paused", isOnline: false },
        { id: "env-4", status: "online", isOnline: true },
      ],
    });

    expect(
      await runEnvironmentsSubcommand(["list", "--online-only"], deps),
    ).toBe(0);
    const onlineOnly = JSON.parse(log.mock.calls[1]?.[0]);
    expect(onlineOnly.connections).toHaveLength(2);
    expect(onlineOnly).toMatchObject({
      nextCursor: "env-6",
      connections: [
        { id: "env-1", status: "online", isOnline: true },
        { id: "env-4", status: "online", isOnline: true },
      ],
    });
  } finally {
    log.mockRestore();
  }
});
