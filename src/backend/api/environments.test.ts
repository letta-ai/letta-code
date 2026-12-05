import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { settingsManager } from "@/settings-manager";
import {
  CloudSandboxAccessDeniedError,
  createAgentSandbox,
  resolveAgentSandboxConnectionId,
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
