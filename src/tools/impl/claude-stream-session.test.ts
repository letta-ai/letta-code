import { afterEach, describe, expect, test } from "bun:test";
import {
  __resetClaudeSessionsForTests,
  runClaudeTurn,
  sendClaudeMessage,
} from "./claude-stream-session";
import {
  BACKGROUND_TEST_TIMEOUT_MS,
  base,
  parseWrite,
  SESSION_ID,
  teardownFixture,
  teardownOpenFixtures,
  trackedFixture,
  transportFixture,
} from "./claude-stream-session.test-helpers";

afterEach(() => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
});

describe("Claude stream sessions", () => {
  test("writes the follow-up as next-priority input without interrupting live work", async () => {
    const fixture = trackedFixture();
    const initialWrite = new Promise<void>((resolve) =>
      fixture.stdin.once("data", () => resolve()),
    );
    const running = runClaudeTurn(
      {
        ...base,
        prompt: "original",
        sessionId: SESSION_ID,
        mcpReminder: "MCP reminder",
      },
      {
        createTransport: ({ args, env }) => {
          expect(env.LETTA_SESSION_ID).toBe(SESSION_ID);
          const reminderIndex = args.indexOf("--append-system-prompt");
          expect(reminderIndex).toBeGreaterThan(-1);
          expect(args[reminderIndex + 1]).toBe(
            `MCP reminder\n\n<system-reminder>Session ID: ${SESSION_ID}</system-reminder>`,
          );
          return fixture.transport;
        },
      },
    );
    await initialWrite;
    expect(parseWrite(fixture, 0).message).toMatchObject({
      content: [
        {
          type: "text",
          text: "original",
        },
      ],
    });
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    const written = new Promise<void>((resolve) =>
      fixture.stdin.once("data", () => resolve()),
    );
    const sending = sendClaudeMessage({
      ...base,
      prompt: "steered",
      sessionId: SESSION_ID,
    });
    await written;
    expect(parseWrite(fixture, 1)).toMatchObject({
      type: "user",
      priority: "next",
      message: { role: "user", content: [{ type: "text", text: "steered" }] },
    });
    expect(await sending).toMatchObject({ mode: "steered", queued: true });
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    fixture.emit({ type: "result", result: "original" });
    expect(fixture.ended()).toBe(false);
    fixture.emit({ type: "result", result: "steered" });
    expect(await running).toMatchObject({ success: true, report: "steered" });
  });

  test(
    "uses the provisional result when Claude exits cleanly after background work",
    async () => {
      const fixture = transportFixture();
      try {
        const running = runClaudeTurn(
          { ...base, prompt: "work", sessionId: SESSION_ID },
          { createTransport: () => fixture.transport },
        );
        await Bun.sleep(0);
        fixture.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "bg1", task_type: "local_bash" }],
        });
        fixture.emit({ type: "result", is_error: false, result: "WAITING" });
        await Bun.sleep(0);
        fixture.finish({ exitCode: 0, exitSignal: null });
        expect(await running).toMatchObject({
          success: true,
          report: "WAITING",
        });
      } finally {
        teardownFixture(fixture);
      }
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );

  test(
    "cancellation while waiting on background tasks settles failed",
    async () => {
      const fixture = transportFixture();
      try {
        let aborted = false;
        fixture.transport.wasAborted = () => aborted;
        const controller = new AbortController();
        const running = runClaudeTurn(
          {
            ...base,
            prompt: "work",
            sessionId: SESSION_ID,
            signal: controller.signal,
          },
          { createTransport: () => fixture.transport },
        );
        await Bun.sleep(0);
        fixture.emit({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "bg1", task_type: "local_bash" }],
        });
        fixture.emit({ type: "result", is_error: false, result: "WAITING" });
        await Bun.sleep(0);
        aborted = true;
        controller.abort(new Error("cancelled"));
        fixture.finish({ exitCode: null, exitSignal: "SIGTERM" });
        expect(await running).toMatchObject({
          success: false,
          error: "cancelled",
          report: "WAITING",
        });
      } finally {
        teardownFixture(fixture);
      }
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );

  test("idle concurrent sends start one resume and serialize the second steer", async () => {
    const fixture = transportFixture();
    let creates = 0;
    const deps = {
      env: { HOME: "/home/test", PATH: "/usr/bin:/bin" },
      createTransport: ({
        args,
        env,
      }: {
        args: string[];
        env: NodeJS.ProcessEnv;
      }) => {
        expect(args).not.toContain("--append-system-prompt");
        if (process.platform !== "win32") {
          expect(env.PATH).toBe("/usr/bin:/bin:/home/test/.local/bin");
        }
        creates++;
        return fixture.transport;
      },
    };
    const image = {
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: "image/png",
        data: "AA==",
      },
    };
    const first = sendClaudeMessage(
      { ...base, prompt: "one", images: [image], sessionId: SESSION_ID },
      deps,
    );
    const second = sendClaudeMessage(
      { ...base, prompt: "two", images: [image], sessionId: SESSION_ID },
      deps,
    );
    const receipt = await first;
    expect(receipt.mode).toBe("resumed");
    expect(await second).toMatchObject({ mode: "steered", queued: true });
    for (const index of [0, 1]) {
      expect(parseWrite(fixture, index).message).toMatchObject({
        content: [{ type: "text", text: index === 0 ? "one" : "two" }, image],
      });
    }
    expect(creates).toBe(1);
    fixture.echo(1);
    fixture.emit({ type: "result", is_error: false, result: "two" });
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "two",
    });
  });

  test("process close before the queued result fails the turn and permits one resume", async () => {
    const failed = trackedFixture();
    const running = runClaudeTurn(
      { ...base, prompt: "one", sessionId: SESSION_ID },
      { createTransport: () => failed.transport },
    );
    const followUp = await sendClaudeMessage({
      ...base,
      prompt: "two",
      sessionId: SESSION_ID,
    });
    expect(followUp.queued).toBe(true);
    failed.stderr.write("boom");
    failed.finish({ exitCode: 1, exitSignal: null });
    expect(await running).toMatchObject({
      success: false,
      error: expect.stringContaining("boom"),
    });
    const resumed = transportFixture();
    const next = await sendClaudeMessage(
      { ...base, prompt: "three", sessionId: SESSION_ID },
      { createTransport: () => resumed.transport },
    );
    expect(next.mode).toBe("resumed");
    resumed.emit({ type: "result", is_error: false, result: "three" });
  });

  test("startup write failure aborts and awaits the child process", async () => {
    const fixture = transportFixture();
    let aborted = false;
    fixture.stdin.write = ((
      _chunk: unknown,
      callback?: (error?: Error | null) => void,
    ) => {
      queueMicrotask(() => callback?.(new Error("write failed")));
      return false;
    }) as typeof fixture.stdin.write;
    const result = await runClaudeTurn(
      { ...base, prompt: "work", sessionId: SESSION_ID },
      {
        createTransport: (options) => {
          options.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              fixture.transport.wasAborted = () => true;
              fixture.finish({ exitCode: null, exitSignal: "SIGTERM" });
            },
            { once: true },
          );
          return fixture.transport;
        },
      },
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("write failed"),
    });
    expect(aborted).toBe(true);
  });

  test("failed follow-up writes preserve the original turn and its input acknowledgement", async () => {
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...base, prompt: "original", sessionId: SESSION_ID },
      { createTransport: () => fixture.transport },
    );
    fixture.echo(0);
    fixture.stdin.write = ((
      _chunk: unknown,
      callback?: (error?: Error | null) => void,
    ) => {
      fixture.emit({
        type: "result",
        result: "original",
        usage: { total_tokens: 17 },
      });
      queueMicrotask(() => callback?.(new Error("write failed")));
      return false;
    }) as typeof fixture.stdin.write;
    await expect(
      sendClaudeMessage({ ...base, prompt: "next", sessionId: SESSION_ID }),
    ).rejects.toThrow("write failed");
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "original",
      totalTokens: 17,
    });
  });

  test("cancellation settles failed and evicts the session", async () => {
    const fixture = transportFixture();
    let aborted = false;
    fixture.transport.wasAborted = () => aborted;
    const controller = new AbortController();
    const running = runClaudeTurn(
      {
        ...base,
        prompt: "work",
        sessionId: SESSION_ID,
        signal: controller.signal,
      },
      { createTransport: () => fixture.transport },
    );
    await Bun.sleep(0);
    aborted = true;
    controller.abort(new Error("cancelled"));
    fixture.finish({ exitCode: null, exitSignal: "SIGINT" });
    expect(await running).toMatchObject({ success: false, error: "cancelled" });
  });
});
