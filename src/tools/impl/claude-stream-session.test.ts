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
  transportFixture,
} from "./claude-stream-session.test-helpers";

afterEach(() => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
});

describe("Claude stream sessions", () => {
  test("awaits the matching interrupt response before accepting a steer", async () => {
    const fixture = transportFixture();
    void runClaudeTurn(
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
    await Bun.sleep(0);
    expect(parseWrite(fixture, 0).message).toMatchObject({
      content: [
        {
          type: "text",
          text: "original",
        },
      ],
    });
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    let accepted = false;
    const sending = sendClaudeMessage({
      ...base,
      prompt: "steered",
      sessionId: SESSION_ID,
    }).then((receipt) => {
      accepted = true;
      return receipt;
    });
    await Bun.sleep(0);
    expect(accepted).toBe(false);
    const control = parseWrite(fixture, 1);
    fixture.emit({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: control.request_id,
        error: "no",
      },
    });
    expect(sending).rejects.toThrow("no");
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
        if (process.platform === "darwin") {
          expect(env.PATH).toBe(
            "/usr/bin:/bin:/home/test/.local/bin:/opt/homebrew/bin:/usr/local/bin",
          );
        } else if (process.platform !== "win32") {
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
    expect((await first).mode).toBe("resumed");
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    await Bun.sleep(0);
    const control = parseWrite(fixture, 1);
    fixture.emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: control.request_id,
        response: {},
      },
    });
    expect((await second).mode).toBe("steered");
    for (const index of [0, 2]) {
      expect(parseWrite(fixture, index).message).toMatchObject({
        content: [{ type: "text", text: index === 0 ? "one" : "two" }, image],
      });
    }
    expect(creates).toBe(1);
    fixture.emit({
      type: "result",
      is_error: true,
      terminal_reason: "aborted_streaming",
      subtype: "error_during_execution",
    });
    fixture.emit({ type: "result", is_error: false, result: "two" });
  });

  test("process close rejects an unacknowledged interrupt and permits one resume", async () => {
    const failed = transportFixture();
    const running = runClaudeTurn(
      { ...base, prompt: "one", sessionId: SESSION_ID },
      { createTransport: () => failed.transport },
    );
    await Bun.sleep(0);
    failed.emit({ type: "stream_event", event: { type: "message_start" } });
    const steering = sendClaudeMessage({
      ...base,
      prompt: "two",
      sessionId: SESSION_ID,
    });
    const steeringFailure = steering.catch((error: unknown) => error);
    await Bun.sleep(0);
    failed.stderr.write("boom");
    failed.finish({ exitCode: 1, exitSignal: null });
    await Bun.sleep(0);
    expect(await steeringFailure).toBeInstanceOf(Error);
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

  test("waits for a replacement result when the old turn wins the interrupt race", async () => {
    const fixture = transportFixture();
    let completed = false;
    const running = runClaudeTurn(
      { ...base, prompt: "old", sessionId: SESSION_ID },
      { createTransport: () => fixture.transport },
    ).then((result) => {
      completed = true;
      return result;
    });
    await Bun.sleep(0);
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    const steering = sendClaudeMessage({
      ...base,
      prompt: "new",
      sessionId: SESSION_ID,
    });
    await Bun.sleep(0);
    const control = parseWrite(fixture, 1);
    fixture.emit({ type: "result", is_error: false, result: "old" });
    expect(completed).toBe(false);
    fixture.emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: control.request_id,
        response: {},
      },
    });
    expect((await steering).mode).toBe("steered");
    fixture.emit({ type: "result", is_error: false, result: "new" });
    expect(await running).toMatchObject({ success: true, report: "new" });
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

  test("replacement write failure aborts after an acknowledged interrupt", async () => {
    const fixture = transportFixture();
    const originalWrite = fixture.stdin.write;
    let failWrites = false;
    fixture.stdin.write = function (
      this: typeof fixture.stdin,
      ...args: Parameters<typeof fixture.stdin.write>
    ) {
      if (!failWrites) return Reflect.apply(originalWrite, this, args);
      const callback = [...args]
        .reverse()
        .find((value) => typeof value === "function") as
        | ((error?: Error | null) => void)
        | undefined;
      queueMicrotask(() => callback?.(new Error("replacement write failed")));
      return false;
    } as typeof fixture.stdin.write;
    let aborted = false;
    const running = runClaudeTurn(
      { ...base, prompt: "old", sessionId: SESSION_ID },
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
    await Bun.sleep(0);
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    const steering = sendClaudeMessage({
      ...base,
      prompt: "new",
      sessionId: SESSION_ID,
    });
    await Bun.sleep(0);
    const control = parseWrite(fixture, 1);
    failWrites = true;
    fixture.emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: control.request_id,
        response: {},
      },
    });
    expect(steering).rejects.toThrow();
    expect(await running).toMatchObject({ success: false });
    expect(aborted).toBe(true);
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
