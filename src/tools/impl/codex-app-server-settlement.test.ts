import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import {
  __resetCodexSessionsForTests,
  startCodexTurn,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";

afterEach(() => __resetCodexSessionsForTests());

describe("Codex app-server settlement", () => {
  test.each(["childExit", "exited"] as const)(
    "preserves the exit signal when stdout ends before %s",
    async (exitSource) => {
      const fake = new FakeCodexTransport();
      const exit = Promise.withResolvers<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>();
      const handle = await startCodexTurn(
        { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
        {
          createTransport: () => ({
            ...fake.transport(),
            childExit: new Promise(() => {}),
            exited: new Promise(() => {}),
            [exitSource]: exit.promise,
          }),
        },
      );
      const eof = once(fake.stdout, "end");
      fake.stdout.end();
      await eof;
      exit.resolve({ code: null, signal: "SIGKILL" });
      expect(await handle.completion).toMatchObject({
        success: false,
        error:
          "Codex app-server closed (signal SIGKILL; possibly out of memory)",
      });
    },
  );

  test("settles and kills the child when stdout ends without an exit", async () => {
    const fake = new FakeCodexTransport();
    const handle = await startCodexTurn(
      { prompt: "Initial", parentAgentId: "parent", cwd: "/repo" },
      {
        createTransport: () => ({
          ...fake.transport(),
          childExit: new Promise(() => {}),
          exited: new Promise(() => {}),
        }),
      },
    );
    fake.stdout.end();
    expect(await handle.completion).toMatchObject({
      success: false,
      error: "Codex app-server closed",
    });
    expect(fake.killed).toBe(true);
  }, 1_000);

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
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    });
    expect(await handle.completion).toMatchObject({
      success: false,
      error: "stream disconnected before completion",
      errorCode: "responseStreamDisconnected:502",
    });
  });
});
