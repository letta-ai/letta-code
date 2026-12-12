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
      message,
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
