import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { STDOUT_EXIT_GRACE_MS } from "@/utils/confirm-process-exit";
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
  teardownOpenFixtures,
  trackedFixture,
} from "./claude-stream-session.test-helpers";

afterEach(() => {
  teardownOpenFixtures();
  __resetClaudeSessionsForTests();
});

test("settles when stdout ends while the CLI is still running", async () => {
  const fixture = trackedFixture({ exitOnStdinEnd: false });
  const receipt = await sendClaudeMessage(
    { ...base, prompt: "work", sessionId: SESSION_ID },
    { createTransport: () => fixture.transport },
  );
  jest.useFakeTimers();
  try {
    const closed = new Promise<void>((resolve) =>
      fixture.stdout.once("end", resolve),
    );
    fixture.stdout.end();
    await closed;
    jest.advanceTimersByTime(STDOUT_EXIT_GRACE_MS);
    expect(await receipt.completion).toMatchObject({
      success: false,
      error: expect.stringContaining("stdout closed before a final result"),
    });
  } finally {
    jest.useRealTimers();
  }
});

describe("Claude stream session lifecycle", () => {
  test(
    "resume waits for a settled session's live process instead of spawning a second",
    async () => {
      const first = trackedFixture({ exitOnStdinEnd: false });
      const running = runClaudeTurn(
        { ...base, prompt: "work", sessionId: SESSION_ID },
        { createTransport: () => first.transport },
      );
      await Bun.sleep(0);
      first.emit({ type: "result", is_error: false, result: "done" });
      expect(await running).toMatchObject({ success: true, report: "done" });

      const second = trackedFixture();
      let creates = 0;
      const sending = sendClaudeMessage(
        { ...base, prompt: "next", sessionId: SESSION_ID },
        {
          createTransport: () => {
            creates++;
            return second.transport;
          },
        },
      );
      await Bun.sleep(10);
      expect(creates).toBe(0);

      first.finish({ exitCode: 0, exitSignal: null });
      const receipt = await sending;
      expect(receipt.mode).toBe("resumed");
      expect(creates).toBe(1);
      second.emit({ type: "result", is_error: false, result: "next" });
      expect(await receipt.completion).toMatchObject({
        success: true,
        report: "next",
      });
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );

  test(
    "concurrent resumes behind an exiting process start only one",
    async () => {
      const first = trackedFixture({ exitOnStdinEnd: false });
      const running = runClaudeTurn(
        { ...base, prompt: "work", sessionId: SESSION_ID },
        { createTransport: () => first.transport },
      );
      await Bun.sleep(0);
      first.emit({ type: "result", is_error: false, result: "done" });
      await running;

      const next = trackedFixture();
      let creates = 0;
      const deps = {
        createTransport: () => {
          creates++;
          return next.transport;
        },
      };
      const one = sendClaudeMessage(
        { ...base, prompt: "one", sessionId: SESSION_ID },
        deps,
      );
      const two = sendClaudeMessage(
        { ...base, prompt: "two", sessionId: SESSION_ID },
        deps,
      );
      await Bun.sleep(0);
      first.finish({ exitCode: 0, exitSignal: null });
      expect((await one).mode).toBe("resumed");
      expect(await two).toMatchObject({ mode: "steered", queued: true });
      expect(creates).toBe(1);
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );

  test("an idle follow-up cancels the old deadline before the next message_start", async () => {
    const fixture = trackedFixture();
    const receipt = await sendClaudeMessage(
      { ...base, prompt: "first", sessionId: SESSION_ID },
      {
        createTransport: () => fixture.transport,
        backgroundTaskWaitCapMs: 100,
      },
    );
    fixture.echo(0);
    jest.useFakeTimers();
    try {
      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bg" }],
      });
      fixture.emit({ type: "result", result: "waiting" });
      jest.advanceTimersByTime(99);
      const followUp = await sendClaudeMessage({
        ...base,
        sessionId: SESSION_ID,
        prompt: "second",
      });
      expect(followUp.queued).toBeUndefined();
      jest.advanceTimersByTime(100);
      expect(fixture.ended()).toBe(false);
      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      });
      fixture.echo(1);
      fixture.emit({ type: "result", result: "answer" });
      expect(await receipt.completion).toMatchObject({
        success: true,
        report: "waiting\n\nanswer",
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test(
    "a background-completion result does not settle a newer input",
    async () => {
      const fixture = trackedFixture();
      let completed = false;
      const running = runClaudeTurn(
        { ...base, prompt: "work", sessionId: SESSION_ID },
        { createTransport: () => fixture.transport },
      ).then((result) => {
        completed = true;
        return result;
      });
      await Bun.sleep(0);
      fixture.echo(0);
      fixture.emit({ type: "stream_event", event: { type: "message_start" } });
      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bg1", task_type: "local_bash" }],
      });
      fixture.emit({ type: "result", is_error: false, result: "STARTED" });
      await Bun.sleep(0);

      const receipt = await sendClaudeMessage({
        ...base,
        prompt: "FOLLOW-UP",
        sessionId: SESSION_ID,
      });
      expect(receipt.mode).toBe("steered");

      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      });
      fixture.emit({ type: "stream_event", event: { type: "message_start" } });
      fixture.emit({ type: "result", is_error: false, result: "" });
      await Bun.sleep(10);
      expect(completed).toBe(false);
      expect(fixture.ended()).toBe(false);

      fixture.echo(1);
      fixture.emit({ type: "stream_event", event: { type: "message_start" } });
      fixture.emit({ type: "result", is_error: false, result: "ANSWER" });
      expect(await running).toMatchObject({
        success: true,
        report: "STARTED\n\nANSWER",
      });
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );

  test(
    "a stray result before a resumed input starts does not settle it empty",
    async () => {
      const fixture = trackedFixture();
      const receipt = await sendClaudeMessage(
        { ...base, prompt: "first", sessionId: SESSION_ID },
        { createTransport: () => fixture.transport },
      );
      expect(receipt.mode).toBe("resumed");
      fixture.emit({
        type: "command_lifecycle",
        command_uuid: parseWrite(fixture, 0).uuid,
        state: "started",
      });
      fixture.emit({ type: "stream_event", event: { type: "message_start" } });
      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "bg1", task_type: "local_bash" }],
      });
      fixture.emit({ type: "result", is_error: false, result: "WAITING" });
      await Bun.sleep(0);
      await sendClaudeMessage({
        ...base,
        prompt: "second",
        sessionId: SESSION_ID,
      });
      let completed = false;
      void receipt.completion?.then(() => {
        completed = true;
      });
      fixture.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
      });
      fixture.emit({ type: "result", is_error: false, result: "" });
      await Bun.sleep(10);
      expect(completed).toBe(false);
      fixture.emit({
        type: "command_lifecycle",
        command_uuid: parseWrite(fixture, 1).uuid,
        state: "started",
      });
      fixture.emit({ type: "result", is_error: false, result: "second" });
      expect(await receipt.completion).toMatchObject({
        success: true,
        report: "WAITING\n\nsecond",
      });
    },
    BACKGROUND_TEST_TIMEOUT_MS,
  );
});

function launchObservedChild() {
  const fixture = trackedFixture();
  const statuses: string[] = [];
  const rowStatuses: string[] = [];
  const onActive = mock(() => {});
  const lifecycle = new SubagentLifecycle({
    taskId: "task-1",
    description: "research",
    onActive,
    openStatusWriter: (initial) => {
      rowStatuses.push(initial);
      return (status) => rowStatuses.push(status);
    },
    format: (notification) => notification.status,
    deliver: (status) => statuses.push(status),
  });
  const running = runClaudeTurn(
    { ...base, prompt: "research", sessionId: SESSION_ID, lifecycle },
    { createTransport: () => fixture.transport },
  );
  return { fixture, lifecycle, statuses, rowStatuses, onActive, running };
}

test("a startup API error never announces activation", async () => {
  const { fixture, lifecycle, statuses, running } = launchObservedChild();
  await Bun.sleep(0);
  fixture.emit({ type: "stream_event", event: { type: "message_start" } });
  fixture.emit({
    type: "assistant",
    error: "rate_limit",
    message: { content: [{ type: "text", text: "429" }] },
  });
  expect(lifecycle.status).toBe("starting");
  fixture.emit({ type: "result", is_error: true, result: "429" });
  expect((await running).success).toBe(false);
  expect(lifecycle.status).toBe("failed");
  lifecycle.deliverTerminal();
  expect(statuses).toEqual(["failed"]);
});
