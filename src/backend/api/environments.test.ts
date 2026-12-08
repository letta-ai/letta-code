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
