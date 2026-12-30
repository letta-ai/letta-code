import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import {
  CloudSandboxAccessDeniedError,
  ComputerResolutionError,
  createAgentSandbox,
  type EnvironmentConnection,
  listEnvironments,
  resolveAgentSandboxConnectionId,
  resolveEnvironmentConnectionId,
} from "./environments";

beforeEach(async () => {
  await settingsManager.reset();
  await settingsManager.initialize();
});
afterEach(() => mock.restore());

test("environment discovery forwards the includeOffline query parameter", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ connections: [], hasNextPage: false }),
  );

  await listEnvironments({ limit: 100, includeOffline: true });

  const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
  expect(url.pathname).toBe("/v1/environments");
  expect(url.searchParams.get("includeOffline")).toBe("true");
});

test.each([
  {
    selector: "workstation",
    status: "offline",
    code: "computer_offline",
    message:
      'Computer "workstation" is offline. Matched: workstation (device-test, offline)',
  },
  {
    selector: "workstation",
    status: "paused",
    code: "computer_paused",
    message:
      'Computer "workstation" is paused. Choose Connect from its menu bar menu to reconnect. Matched: workstation (device-test, paused)',
  },
  {
    selector: "missing",
    status: "offline",
    code: "computer_not_found",
    message:
      'Computer "missing" not found. Run `letta computers list` to discover available computers.',
  },
] as const)(
  "resolves $selector with $status discovery as $code",
  async ({ selector, status, code, message }) => {
    const paused = status === "paused";
    const environment: EnvironmentConnection = {
      id: "env-test",
      deviceId: "device-test",
      connectionName: "workstation",
      connectionId: paused ? "conn-test" : null,
      organizationId: "org-test",
      podId: null,
      connectedAt: null,
      lastHeartbeat: paused ? Date.now() : null,
      lastSeenAt: 0,
      firstSeenAt: 0,
      status,
    };
    const fetch = (async (input) => {
      const { searchParams } = new URL(String(input));
      return Response.json({
        connections:
          paused || searchParams.get("includeOffline") === "true"
            ? [environment]
            : [],
        hasNextPage: false,
      });
    }) as typeof globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation(fetch);

    await expect(
      resolveEnvironmentConnectionId(selector),
    ).rejects.toMatchObject({
      constructor: ComputerResolutionError,
      code,
      offlineDeviceId: code === "computer_offline" ? "device-test" : undefined,
      message,
    });
  },
);

function connection(
  overrides: Partial<EnvironmentConnection>,
): EnvironmentConnection {
  return {
    id: "env-test",
    deviceId: "device-test",
    connectionName: "workstation",
    connectionId: null,
    organizationId: "org-test",
    podId: null,
    connectedAt: null,
    lastHeartbeat: null,
    lastSeenAt: 0,
    firstSeenAt: 0,
    status: "offline",
    ...overrides,
  };
}

function listing(
  connections: EnvironmentConnection[],
): typeof listEnvironments {
  return async () => ({ connections, hasNextPage: false });
}

test("stale connection name resolves to the newest online connection on the same device", async () => {
  const now = Date.now();
  const connections = [
    connection({ id: "env-old", connectionName: "workstation-1" }),
    connection({
      id: "env-older",
      connectionName: "workstation-2",
      connectionId: "conn-older",
      lastHeartbeat: now - 30_000,
      status: "online",
    }),
    connection({
      id: "env-new",
      connectionName: "workstation-3",
      connectionId: "conn-new",
      lastHeartbeat: now - 1_000,
      status: "online",
    }),
    connection({
      id: "env-other",
      deviceId: "device-other",
      connectionName: "laptop",
      connectionId: "conn-other",
      lastHeartbeat: now,
      status: "online",
    }),
  ];

  const resolved = await resolveEnvironmentConnectionId(
    "workstation-1",
    listing(connections),
  );

  expect(resolved.connectionId).toBe("conn-new");
  expect(resolved.environment.id).toBe("env-new");
});

test.each([
  {
    name: "multiple devices",
    matches: [
      connection({ id: "env-a", deviceId: "device-a" }),
      connection({ id: "env-b", deviceId: "device-b" }),
    ],
  },
  {
    name: "an empty device id",
    matches: [connection({ id: "env-a", deviceId: " " })],
  },
])(
  "offline matches spanning $name do not fall back to another connection",
  async ({ matches }) => {
    const online = [
      connection({
        id: "env-online-a",
        deviceId: "device-a",
        connectionName: "other-a",
        connectionId: "conn-a",
        lastHeartbeat: Date.now(),
        status: "online",
      }),
      connection({
        id: "env-online-empty",
        deviceId: "",
        connectionName: "other-empty",
        connectionId: "conn-empty",
        lastHeartbeat: Date.now(),
        status: "online",
      }),
    ];

    await expect(
      resolveEnvironmentConnectionId(
        "workstation",
        listing([...matches, ...online]),
      ),
    ).rejects.toMatchObject({
      constructor: ComputerResolutionError,
      code: "computer_offline",
      offlineDeviceId: undefined,
    });
  },
);

test.each([
  { status: "offline", code: "computer_offline" },
  { status: "paused", code: "computer_paused" },
] as const)(
  "$status match with no online connection on its device stays $code",
  async ({ status, code }) => {
    const connections = [
      connection({
        connectionName: "workstation-1",
        connectionId: status === "paused" ? "conn-paused" : null,
        lastHeartbeat: status === "paused" ? Date.now() : null,
        status,
      }),
      connection({
        id: "env-stale",
        connectionName: "workstation-2",
        connectionId: "conn-stale",
        lastHeartbeat: Date.now() - 600_000,
        status: "online",
      }),
      connection({
        id: "env-other",
        deviceId: "device-other",
        connectionName: "laptop",
        connectionId: "conn-other",
        lastHeartbeat: Date.now(),
        status: "online",
      }),
    ];

    await expect(
      resolveEnvironmentConnectionId("workstation-1", listing(connections)),
    ).rejects.toMatchObject({
      constructor: ComputerResolutionError,
      code,
    });
  },
);

test.each([
  [
    "errorCode",
    "SANDBOX_SIZE_CHOICE_DISABLED",
    "Selecting sandbox size is not supported on this org.",
  ],
  ["errorCode", "CLOUD_SANDBOX_DISABLED", "Cloud computers are disabled."],
  ["code", "CLOUD_SANDBOX_NOT_INCLUDED", "Cloud computers are not included."],
  ["errorCode", "SANDBOX_CREDITS_EXHAUSTED", "Cloud requires credits."],
  ["errorCode", "agents-limit-exceeded", "Agent limit reached."],
])(
  "cloud sandbox creation surfaces a policy denial (%s: %s)",
  async (field, code, message) => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ [field]: code, message }, { status: 403 }),
    );

    await expect(
      resolveAgentSandboxConnectionId("agent-test"),
    ).rejects.toMatchObject({
      constructor: CloudSandboxAccessDeniedError,
      code,
      message,
    });
  },
);

test("cloud sandbox creation retries a transient 520 with the same payload", async () => {
  const sandbox = {
    sandboxId: "sandbox-test",
    deviceId: "device-test",
    connectionName: "worker",
    resumed: true,
  };
  const fetchMock = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("upstream error", { status: 520 }))
    .mockResolvedValueOnce(Response.json(sandbox));
  const retryDelay = mock(async (_ms: number) => {});

  await expect(
    createAgentSandbox("agent-test", {
      conversationId: "conversation-test",
      sandboxSize: "large",
      retryDelay,
    }),
  ).resolves.toEqual(sandbox);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls.map(([, init]) => init?.body)).toEqual([
    JSON.stringify({
      conversationId: "conversation-test",
      sandboxSize: "large",
    }),
    JSON.stringify({
      conversationId: "conversation-test",
      sandboxSize: "large",
    }),
  ]);
  expect(retryDelay.mock.calls).toEqual([[1000]]);
});

const sandboxPollStart = Date.UTC(2026, 0, 1);
const offlineSandbox: EnvironmentConnection = {
  id: "env-test",
  deviceId: "device-test",
  connectionName: "worker",
  connectionId: null,
  organizationId: "org-test",
  podId: null,
  connectedAt: null,
  lastHeartbeat: null,
  lastSeenAt: 0,
  firstSeenAt: 0,
  status: "offline",
};

function rateLimitResponse(retryAfter?: string): Response {
  return new Response(null, {
    status: 429,
    headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  });
}

function mockSandboxPolling(...responses: Response[]) {
  let elapsedMs = 0;
  const pollTimesMs: number[] = [];
  spyOn(Date, "now").mockImplementation(() => sandboxPollStart + elapsedMs);
  const fetch = Object.assign(
    async () => {
      const response = responses[pollTimesMs.length];
      pollTimesMs.push(elapsedMs);
      return (
        response ??
        Response.json({
          ...offlineSandbox,
          connectionId: "conn-test",
          lastHeartbeat: Date.now(),
          status: "online",
        })
      );
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        sandboxId: "sandbox-test",
        deviceId: offlineSandbox.deviceId,
        connectionName: offlineSandbox.connectionName,
      }),
    )
    .mockImplementation(fetch);

  const retryDelay = async (ms: number) => {
    elapsedMs += ms;
  };
  return { pollTimesMs, retryDelay };
}

test("cloud sandbox polls back off on consecutive 429s and reset after other responses", async () => {
  const { pollTimesMs, retryDelay } = mockSandboxPolling(
    rateLimitResponse(),
    rateLimitResponse(),
    new Response(null, { status: 503 }),
    rateLimitResponse(),
    Response.json(offlineSandbox),
    rateLimitResponse(),
  );

  await expect(
    resolveAgentSandboxConnectionId("agent-test", {
      pollIntervalMs: 10,
      retryDelay,
    }),
  ).resolves.toMatchObject({ connectionId: "conn-test" });
  expect(pollTimesMs).toEqual([0, 20, 60, 70, 90, 100, 120]);
});

test.each(["45", new Date(sandboxPollStart + 95_000).toUTCString()])(
  "cloud sandbox polls cap exponential backoff and honor Retry-After %s",
  async (retryAfter) => {
    const { pollTimesMs, retryDelay } = mockSandboxPolling(
      rateLimitResponse(),
      rateLimitResponse(),
      rateLimitResponse(retryAfter),
    );

    await expect(
      resolveAgentSandboxConnectionId("agent-test", {
        pollIntervalMs: 10_000,
        retryDelay,
      }),
    ).resolves.toMatchObject({ connectionId: "conn-test" });
    expect(pollTimesMs).toEqual([0, 20_000, 50_000, 95_000]);
  },
);

test.each([
  { code: "cloud_sandbox_register_timeout", response: rateLimitResponse("60") },
  {
    code: "cloud_sandbox_online_timeout",
    response: Response.json(offlineSandbox),
  },
])(
  "cloud sandbox polling stops at the deadline with $code",
  async ({ code, response }) => {
    const { pollTimesMs, retryDelay } = mockSandboxPolling(
      new Response(null, { status: 404 }),
      response,
    );

    await expect(
      resolveAgentSandboxConnectionId("agent-test", {
        pollIntervalMs: 10,
        timeoutMs: 15,
        retryDelay,
      }),
    ).rejects.toMatchObject({ constructor: ComputerResolutionError, code });
    expect(pollTimesMs).toEqual([0, 10]);
    expect(Date.now()).toBe(sandboxPollStart + 15);
  },
);
