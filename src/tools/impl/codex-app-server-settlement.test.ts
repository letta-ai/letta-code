import { afterEach, describe, expect, test } from "bun:test";
import {
  __resetCodexSessionsForTests,
  startCodexTurn,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";

afterEach(() => __resetCodexSessionsForTests());

describe("Codex app-server settlement", () => {
  test.each([false, true])(
    "settles on stdout EOF with terminal frame: %s",
    async (terminal) => {
      const fake = new FakeCodexTransport();
      const handle = await startCodexTurn(
        { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
        {
          createTransport: () => ({
            ...fake.transport(),
            exited: new Promise(() => {}),
          }),
        },
      );
      if (terminal) fake.complete("finished");
      fake.stdout.end();
      expect(await handle.completion).toMatchObject(
        terminal ? { success: true, report: "finished" } : { success: false },
      );
    },
  );

  test("fails immediately on a non-retrying error for the active turn", async () => {
    const fake = new FakeCodexTransport();
    const handle = await startCodexTurn(
      { prompt: "Implement it", parentAgentId: "parent", cwd: "/repo" },
      { createTransport: () => fake.transport(), sleep: async () => {} },
    );
    fake.errorNotification({ message: "different turn" }, "turn-other");
    fake.errorNotification({ message: "Reconnecting... 1/5" }, "turn-1", true);
    fake.errorNotification({
      message: "stream disconnected before completion",
    });
    expect(await handle.completion).toMatchObject({
      success: false,
      error: "stream disconnected before completion",
    });
  });
});
