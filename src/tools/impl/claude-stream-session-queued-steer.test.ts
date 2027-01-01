import { afterEach, describe, expect, test } from "bun:test";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  __resetClaudeSessionsForTests,
  hasActiveClaudeTurn,
  runClaudeTurn,
  sendClaudeMessage,
  stopClaudeSession,
} from "./claude-stream-session";
import {
  base,
  parseWrite,
  SESSION_ID,
  teardownOpenFixtures,
  trackedFixture,
} from "./claude-stream-session.test-helpers";

afterEach(() => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
});

const options = { ...base, sessionId: SESSION_ID };

describe("Claude follow-up input", () => {
  test("a follow-up from onStarted shares the initial launch before any model output", async () => {
    const fixture = trackedFixture();
    let creates = 0;
    const deps = {
      createTransport: () => {
        creates++;
        return fixture.transport;
      },
    };
    let sending: ReturnType<typeof sendClaudeMessage> | undefined;
    const running = runClaudeTurn(
      {
        ...options,
        prompt: "original",
        onStarted(sessionId) {
          sending = sendClaudeMessage(
            { ...base, sessionId, prompt: "next" },
            deps,
          );
        },
      },
      deps,
    );
    expect(hasActiveClaudeTurn(SESSION_ID)).toBe(true);
    expect(await sending).toMatchObject({ mode: "steered", queued: true });
    expect(creates).toBe(1);
    expect(
      fixture.writes.map((line) => JSON.parse(line).message.content[0].text),
    ).toEqual(["original", "next"]);
    fixture.echo(0);
    fixture.emit({ type: "result", result: "original" });
    expect(fixture.ended()).toBe(false);
    fixture.echo(1);
    fixture.emit({ type: "result", result: "next" });
    expect(await running).toMatchObject({ success: true, report: "next" });
  });

  test("a failed launch releases the session ID for the next send", async () => {
    const fail = {
      createTransport: () => {
        throw new Error("failed launch");
      },
    };
    const running = runClaudeTurn({ ...options, prompt: "original" }, fail);
    const sending = sendClaudeMessage({ ...options, prompt: "next" }, fail);
    await expect(sending).rejects.toThrow("failed launch");
    expect((await running).success).toBe(false);
    expect(hasActiveClaudeTurn(SESSION_ID)).toBe(false);
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...options, prompt: "retry" },
      { createTransport: () => fixture.transport },
    );
    expect(receipt.mode).toBe("resumed");
    fixture.emit({ type: "result", result: "done" });
    expect((await receipt.completion)?.success).toBe(true);
  });

  test("two queued inputs can share a single result after the original turn", async () => {
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...options, prompt: "original" },
      { createTransport: () => fixture.transport },
    );
    fixture.echo(0);
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    const sends = ["second", "third"].map((prompt) =>
      sendClaudeMessage({ ...options, prompt }),
    );
    for (const send of sends) expect((await send).queued).toBe(true);
    expect(fixture.writes).toHaveLength(3);
    fixture.emit({ type: "result", result: "first" });
    expect(fixture.ended()).toBe(false);
    for (const i of [1, 2])
      fixture.emit({
        type: "command_lifecycle",
        state: "started",
        command_uuid: parseWrite(fixture, i).uuid,
      });
    fixture.emit({ type: "result", result: "both" });
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "both",
    });
  });

  test("cancellation after dispatch cannot abort the worker or duplicate an accepted input", async () => {
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...options, prompt: "original" },
      { createTransport: () => fixture.transport },
    );
    fixture.echo(0);
    const controller = new AbortController();
    fixture.stdin.once("data", () => {
      controller.abort();
      fixture.emit({ type: "result", result: "original" });
      fixture.echo(1);
      fixture.emit({ type: "result", result: "next" });
    });
    const followUp = await sendClaudeMessage({
      ...options,
      prompt: "next",
      signal: controller.signal,
    });
    expect(followUp.queued).toBe(true);
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "next",
    });
    expect(fixture.writes).toHaveLength(2);
  });

  test("a cancelled follow-up never interrupts the running command", async () => {
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...options, prompt: "original" },
      { createTransport: () => fixture.transport },
    );
    fixture.emit({ type: "stream_event", event: { type: "message_start" } });
    const controller = new AbortController();
    const sending = sendClaudeMessage({
      ...options,
      prompt: "cancelled",
      signal: controller.signal,
    });
    controller.abort(new Error("cancelled"));
    await expect(sending).rejects.toThrow("cancelled");
    expect(fixture.writes).toHaveLength(1);
    fixture.emit({ type: "result", result: "original" });
    expect(await receipt.completion).toMatchObject({
      success: true,
      report: "original",
    });
  });
});

test("a stop wins over a late result and rejects an in-flight steer", async () => {
  const fixture = trackedFixture();
  const receipt = await sendClaudeMessage(
    { ...options, prompt: "original" },
    { createTransport: () => fixture.transport },
  );
  let stopped: Promise<boolean> | undefined;
  fixture.stdin.once("data", () => {
    stopped = stopClaudeSession(SESSION_ID);
    fixture.echo(1);
    fixture.emit({ type: "result", result: "late" });
    fixture.finish({ exitCode: null, exitSignal: "SIGTERM" });
  });
  await expect(
    sendClaudeMessage({ ...options, prompt: "next" }),
  ).rejects.toThrow();
  expect(await stopped).toBe(true);
  expect(await receipt.completion).toMatchObject({
    success: false,
    error: "Stopped by parent",
  });
});

test("a stop from onStarted cancels a pending launch before stdin opens", async () => {
  const fixture = trackedFixture();
  let stopping: Promise<boolean> | undefined;
  const running = runClaudeTurn(
    {
      ...options,
      prompt: "work",
      onStarted(id) {
        stopping = stopClaudeSession(id);
      },
    },
    { createTransport: () => fixture.transport },
  );
  expect(await stopping).toBe(true);
  expect(await running).toMatchObject({
    success: false,
    error: "Stopped by parent",
  });
  expect(fixture.writes).toHaveLength(0);
});

test("a restricted follow-up cannot inherit a running worker's bypass permissions", async () => {
  const fixture = trackedFixture();
  const receipt = await runWithRuntimeContext(
    { permissionMode: "unrestricted", sessionSource: "headless" },
    () =>
      sendClaudeMessage(
        { ...options, prompt: "work" },
        {
          createTransport: ({ args }) => {
            expect(args).toContain("bypassPermissions");
            return fixture.transport;
          },
        },
      ),
  );
  await expect(
    runWithRuntimeContext({ permissionMode: "standard" }, () =>
      sendClaudeMessage({ ...options, prompt: "restricted" }),
    ),
  ).rejects.toThrow();
  expect(fixture.writes).toHaveLength(1);
  fixture.emit({ type: "result", result: "ok" });
  expect((await receipt.completion)?.success).toBe(true);
});
