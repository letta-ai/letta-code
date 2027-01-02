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

test("reconciles completed stream blocks with assistant replays and drops abandoned deltas", async () => {
  const fixture = trackedFixture();
  const text: string[] = [];
  const summaries: string[] = [];
  const receipt = await sendClaudeMessage(
    {
      ...base,
      prompt: "work",
      sessionId: SESSION_ID,
      onText: (t, phase) => text.push(`${phase} ${t}`),
      onReasoning: (t) => summaries.push(t),
    },
    { createTransport: () => fixture.transport },
  );
  const stream = (type: string, fields = {}) =>
    fixture.emit({ type: "stream_event", event: { type, ...fields } });
  const start = (id: string) => stream("message_start", { message: { id } });
  const thinking = (index: number, parts: string[]) => {
    stream("content_block_start", {
      index,
      content_block: { type: "thinking", thinking: "" },
    });
    for (const part of parts)
      stream("content_block_delta", {
        index,
        delta: { type: "thinking_delta", thinking: part },
      });
    stream("content_block_stop", { index });
  };
  start("retry");
  thinking(0, ["discard"]);
  start("answer");
  thinking(0, ["part", " one"]);
  thinking(1, ["part two"]);
  stream("message_stop");
  const prefix = "x".repeat(1000);
  const message = {
    id: "answer",
    content: [
      { type: "thinking", thinking: "part one" },
      { type: "text", text: `${prefix}a` },
      { type: "text", text: `${prefix}b` },
    ],
  };
  fixture.emit({
    type: "assistant",
    message: { ...message, stop_reason: "tool_use" },
  });
  fixture.emit({ type: "assistant", message });
  start("final");
  stream("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "ok" },
  });
  stream("content_block_stop", { index: 0 });
  stream("message_delta", { delta: { stop_reason: "end_turn" } });
  stream("message_stop");
  fixture.emit({
    type: "assistant",
    message: { id: "final", content: [{ type: "text", text: "ok" }] },
  });
  fixture.emit({ type: "result", result: "ok" });
  expect((await receipt.completion)?.success).toBe(true);
  expect(summaries).toEqual(["part one", "part two"]);
  expect(text).toEqual([
    `commentary ${prefix}a`,
    `commentary ${prefix}b`,
    "final_answer ok",
  ]);
});

test("assistant text before message_delta inherits the stream phase exactly once", async () => {
  const fixture = trackedFixture();
  const seen: string[] = [];
  const receipt = await sendClaudeMessage(
    {
      ...base,
      prompt: "work",
      sessionId: SESSION_ID,
      onText: (text, phase) => seen.push(`${phase} ${text}`),
    },
    { createTransport: () => fixture.transport },
  );
  const stream = (type: string, fields = {}) =>
    fixture.emit({ type: "stream_event", event: { type, ...fields } });
  const expected: string[] = [];
  for (const [id, reason, phase] of [
    ["checking", "tool_use", "commentary"],
    ["done", "end_turn", "final_answer"],
  ] as const) {
    const block = { type: "text", text: id };
    stream("message_start", { message: { id } });
    if (id === "checking") {
      stream("content_block_start", { index: 0, content_block: block });
      stream("content_block_stop", { index: 0 });
    }
    fixture.emit({
      type: "assistant",
      message: { id, stop_reason: null, content: [block] },
    });
    expect(seen).toEqual(expected);
    stream("message_delta", { delta: { stop_reason: reason } });
    stream("message_stop");
    expected.push(`${phase} ${id}`);
    expect(seen).toEqual(expected);
    fixture.emit({
      type: "assistant",
      message: { id, stop_reason: reason, content: [block] },
    });
  }
  fixture.emit({ type: "result", result: "done" });
  expect((await receipt.completion)?.success).toBe(true);
  expect(seen).toEqual(expected);
});

test("assistant tool blocks identify commentary without a stop reason", async () => {
  const fixture = trackedFixture();
  const seen: string[] = [];
  const receipt = await sendClaudeMessage(
    {
      ...base,
      prompt: "work",
      sessionId: SESSION_ID,
      onText: (text, phase) => seen.push(`${phase} ${text}`),
    },
    { createTransport: () => fixture.transport },
  );
  for (const type of ["tool_use", "server_tool_use", "mcp_tool_use"]) {
    fixture.emit({
      type: "assistant",
      message: {
        id: type,
        content: [
          { type: "text", text: type },
          { type, id: type, name: "search", input: {} },
        ],
      },
    });
  }
  fixture.emit({
    type: "assistant",
    message: {
      id: "last",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "done" }],
    },
  });
  fixture.emit({ type: "result", result: "done" });
  expect((await receipt.completion)?.success).toBe(true);
  expect(seen).toEqual([
    "commentary tool_use",
    "commentary server_tool_use",
    "commentary mcp_tool_use",
    "final_answer done",
  ]);
});

test("a replay from before resume does not turn on acknowledgements for a no-echo CLI", async () => {
  const fixture = trackedFixture();
  const receipt = await sendClaudeMessage(
    { ...base, prompt: "work", sessionId: SESSION_ID },
    { createTransport: () => fixture.transport },
  );
  fixture.emit({ type: "user", isReplay: true, uuid: "old-message" });
  fixture.emit({ type: "result", result: "ok" });
  fixture.finish({ exitCode: 0, exitSignal: null });
  expect(await receipt.completion).toMatchObject({
    success: true,
    report: "ok",
  });
});

test("a CLI error before input acknowledgement preserves the resume failure", async () => {
  const fixture = trackedFixture();
  const receipt = await sendClaudeMessage(
    { ...base, prompt: "work", sessionId: SESSION_ID },
    { createTransport: () => fixture.transport },
  );
  fixture.emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["No conversation found"],
  });
  expect(await receipt.completion).toMatchObject({
    success: false,
    error: "No conversation found",
  });
});

test("matches server tools to their failed results once across retries and compaction", async () => {
  const fixture = trackedFixture();
  const results: unknown[] = [];
  const summaries: string[] = [];
  const receipt = await sendClaudeMessage(
    {
      ...base,
      prompt: "work",
      sessionId: SESSION_ID,
      onReasoning: (t) => summaries.push(t),
      onToolResult: (result) => results.push(result),
    },
    { createTransport: () => fixture.transport },
  );
  fixture.emit({ type: "system", subtype: "init", model: "claude-sonnet-4-6" });
  const call = {
    type: "server_tool_use",
    id: "tool_1",
    name: "web_search",
    input: { query: "example" },
  };
  const result = {
    type: "web_search_tool_result",
    tool_use_id: "tool_1",
    content: {
      type: "web_search_tool_result_error",
      error_code: "unavailable",
    },
  };
  const message = { id: "m1", content: [call, result] };
  fixture.emit({ type: "assistant", message });
  fixture.emit({ type: "assistant", message });
  for (const subtype of ["api_retry", "compact_boundary"]) {
    for (const event of [
      { type: "message_start", message: { id: "retry" } },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "abandoned" },
      },
      { type: "content_block_stop", index: 0 },
    ])
      fixture.emit({ type: "stream_event", event });
    fixture.emit({ type: "system", subtype });
    fixture.emit({ type: "stream_event", event: { type: "message_stop" } });
  }
  fixture.emit({ type: "result", result: "ok" });
  expect(await receipt.completion).toMatchObject({
    success: true,
    model: "claude-sonnet-4-6",
  });
  expect(results).toEqual([
    {
      id: "tool_1",
      name: "web_search",
      isError: true,
      output: JSON.stringify(result.content),
    },
  ]);
  expect(summaries).toEqual([]);
});
