import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import {
  CloudSandboxAccessDeniedError,
  ComputerResolutionError,
  createAgentSandbox,
  resolveAgentSandboxConnectionId,
  WorkerSandboxExpiredError,
} from "./environments";

beforeEach(async () => {
  await settingsManager.reset();
  await settingsManager.initialize();
});
afterEach(() => mock.restore());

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

test.each([
  [403, "FORBIDDEN"],
  [500, "CLOUD_SANDBOX_DISABLED"],
])(
  "cloud sandbox creation reports HTTP %i with code %s as a resolution failure",
  async (status, errorCode) => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ errorCode, message: "Request failed" }, { status }),
    );

    await expect(
      resolveAgentSandboxConnectionId("agent-test"),
    ).rejects.toMatchObject({
      constructor: ComputerResolutionError,
      code: "cloud_sandbox_create_failed",
      httpStatus: status,
    });
  },
);

test("cloud sandbox creation retains the status of a mapped API error", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { error: "Cloud sandboxes are only available for pro or enterprise" },
      { status: 403 },
    ),
  );

  await expect(
    resolveAgentSandboxConnectionId("agent-test"),
  ).rejects.toMatchObject({
    code: "cloud_sandbox_create_failed",
    httpStatus: 403,
    cause: expect.objectContaining({ message: "PLAN_UPGRADE_REQUIRED" }),
  });
});

test("cloud sandbox online timeout retains the last poll HTTP error after an offline response", async () => {
  const startedAt = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(startedAt);
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ deviceId: "device-test", connectionName: "worker" }),
    )
    .mockResolvedValueOnce(
      Response.json({
        deviceId: "device-test",
        connectionName: "worker",
        connectionId: null,
      }),
    )
    .mockImplementation(
      Object.assign(
        async () => {
          clock.mockReturnValue(startedAt + 100);
          return Response.json({ detail: "Not found" }, { status: 404 });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );

  await expect(
    resolveAgentSandboxConnectionId("agent-test", {
      timeoutMs: 100,
      pollIntervalMs: 1,
    }),
  ).rejects.toMatchObject({
    code: "cloud_sandbox_online_timeout",
    httpStatus: 404,
    cause: expect.objectContaining({ status: 404 }),
  });
});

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

test("cloud sandbox creation surfaces the HTTP status after exhausting retries", async () => {
  const fetchMock = spyOn(globalThis, "fetch");
  for (let attempt = 0; attempt < 3; attempt++) {
    fetchMock.mockResolvedValueOnce(
      new Response("upstream error", { status: 520 }),
    );
  }
  const retryDelay = mock(async (_ms: number) => {});

  await expect(
    resolveAgentSandboxConnectionId("agent-test", { retryDelay }),
  ).rejects.toMatchObject({
    constructor: ComputerResolutionError,
    code: "cloud_sandbox_create_failed",
    httpStatus: 520,
  });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(retryDelay.mock.calls).toEqual([[1000], [2000]]);
});

test.each([403, 410, 500, 524])(
  "cloud sandbox creation does not retry HTTP %i",
  async (status) => {
    const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("request failed", { status }),
    );
    const result = resolveAgentSandboxConnectionId("agent-test", {
      resumeOnly: true,
      retryDelay: async () => {},
    });

    if (status === 410) {
      await expect(result).rejects.toBeInstanceOf(WorkerSandboxExpiredError);
    } else {
      await expect(result).rejects.toMatchObject({
        code: "cloud_sandbox_create_failed",
        httpStatus: status,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

test.each([
  [{ waitForClones: false }, {}],
  [{ waitForClones: true, resumeOnly: true }, { resumeOnly: true }],
] as const)(
  "omits the clone wait flag for sandbox options %j",
  async (options, body) => {
    const fetchMock = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ deviceId: "device-test", resumed: true }),
    );

    await createAgentSandbox("agent-test", options);

    expect(fetchMock.mock.calls.map(([, init]) => init?.body)).toEqual([
      JSON.stringify(body),
    ]);
  },
);
