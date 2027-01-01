import { afterEach, expect, jest, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  __resetCodexSessionsForTests,
  sendCodexMessage,
  startCodexTurn,
  stopCodexSession,
} from "./codex-app-server";
import { FakeCodexTransport } from "./codex-test-transport";

afterEach(() => {
  __resetCodexSessionsForTests();
  jest.useRealTimers();
});

async function activeSession(signal?: AbortSignal, confirmed = true) {
  const fake = new FakeCodexTransport();
  const options = { parentAgentId: "parent", cwd: "/repo" };
  const exited = Promise.withResolvers<{ code: number; signal: null }>();
  const initial = await startCodexTurn(
    { ...options, signal, prompt: "Initial" },
    {
      createTransport: () => ({
        ...fake.transport(),
        exited: exited.promise,
        kill: () => {
          fake.killed = true;
          if (confirmed) exited.resolve({ code: 0, signal: null });
        },
      }),
    },
  );
  jest.useFakeTimers();
  const send = (prompt: string) =>
    sendCodexMessage({ ...options, threadId: initial.threadId, prompt });
  const queue = async (prompt: string) => {
    const pending = Promise.withResolvers<number>();
    fake.onSteer = (id) => {
      pending.resolve(id);
      return true;
    };
    const delivery = send(prompt);
    const id = await pending.promise;
    jest.advanceTimersByTime(10_000);
    expect(await delivery).toMatchObject({ mode: "steered", queued: true });
    return id;
  };
  return { fake, initial, send, queue, exited };
}

test("a queued steer accepts a late reply without blocking the next steer", async () => {
  const { fake, initial, send, queue } = await activeSession();
  const id = await queue("First");
  jest.advanceTimersByTime(50_000);
  expect(fake.killed).toBe(false);
  fake.onSteer = undefined;
  expect(await send("Second")).toMatchObject({
    mode: "steered",
    turnId: initial.turnId,
  });
  fake.stdout.write(
    `${JSON.stringify({ id, result: { turnId: initial.turnId } })}\n`,
  );
  fake.complete();
  expect(await initial.completion).toMatchObject({ success: true });
  expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(
    1,
  );
});

test.each(["missing", "rejected", "accepted"])(
  "replays only unacknowledged inputs in order when the first reply is %s",
  async (reply) => {
    const { fake, initial, queue } = await activeSession();
    const id = await queue("First");
    await queue("Second");
    if (reply !== "missing") {
      const response =
        reply === "accepted"
          ? { id, result: { turnId: initial.turnId } }
          : { id, error: { message: "no active turn to steer" } };
      fake.stdout.write(`${JSON.stringify(response)}\n`);
    }
    const started = Promise.withResolvers<void>();
    fake.onTurnStarted = started.resolve;
    fake.complete("Original result");
    await started.promise;
    const starts = fake.requests.filter((r) => r.method === "turn/start");
    expect(starts).toHaveLength(2);
    const expected = reply === "accepted" ? ["Second"] : ["First", "Second"];
    expect(starts[1]?.params).toMatchObject({
      input: expected.map((text) => ({ type: "text", text })),
    });
    fake.stdout.write(`${JSON.stringify({ id, result: {} })}\n`);
    fake.complete("Follow-up result");
    expect(await initial.completion).toMatchObject({
      success: true,
      report: "Original result\n\nFollow-up result",
    });
  },
);

test("completion before the queue receipt releases an unanswered steer", async () => {
  const { fake, initial, send } = await activeSession();
  const sent = Promise.withResolvers<void>();
  fake.onSteer = () => {
    sent.resolve();
    return true;
  };
  const next = send("Follow-up");
  await sent.promise;
  fake.complete();
  expect(await initial.completion).toMatchObject({ success: true });
  const receipt = await next;
  expect(receipt.mode).toBe("new_turn");
  fake.complete();
  expect(await receipt.completion).toMatchObject({ success: true });
});

test("Stop terminates a session with an unanswered steer", async () => {
  const { initial, queue } = await activeSession();
  await queue("Pending");
  expect(await stopCodexSession(initial.threadId)).toBe(true);
  expect((await initial.completion).success).toBe(false);
});

test("session failure reports undelivered queued input", async () => {
  const { initial, queue, exited } = await activeSession();
  await queue("Pending");
  exited.resolve({ code: 1, signal: null });
  expect(await initial.completion).toMatchObject({
    success: false,
    error: expect.stringContaining("Queued message delivery failed"),
  });
});

test("an unanswered interrupt cannot kill the next turn", async () => {
  const { fake, initial, send } = await activeSession();
  fake.ignoreInterrupt = true;
  const interrupted = initial.interrupt();
  fake.complete();
  await initial.completion;
  await interrupted;
  const next = await send("Next");
  jest.advanceTimersByTime(60_000);
  expect(fake.killed).toBe(false);
  fake.complete();
  expect(await next.completion).toMatchObject({ success: true });
});

test.each([true, false])(
  "aborting a stuck command confirms workload exit (ignored interrupt %s)",
  async (ignored) => {
    const controller = new AbortController();
    const { fake, initial } = await activeSession(controller.signal);
    fake.ignoreInterrupt = ignored;
    fake.item("item/started", {
      type: "commandExecution",
      id: "shell",
      status: "inProgress",
    });
    controller.abort();
    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(fake.killed).toBe(true);
    expect(await initial.completion).toMatchObject({ success: false });
  },
);

test("a terminal turn with a live command waits for verified exit", async () => {
  const { fake, initial, exited } = await activeSession(undefined, false);
  fake.item("item/started", {
    type: "commandExecution",
    id: "shell",
    status: "inProgress",
  });
  await initial.interrupt();
  fake.complete();
  await Promise.resolve();
  await Promise.resolve();
  expect(fake.killed).toBe(true);
  exited.resolve({ code: 0, signal: null });
  expect(await initial.completion).toMatchObject({ success: false });
});

test("a failed workload stop reaches the interrupted caller", async () => {
  const { fake, initial } = await activeSession(undefined, false);
  await initial.interrupt();
  jest.advanceTimersByTime(5000);
  await Promise.resolve();
  expect(fake.killed).toBe(true);
  jest.advanceTimersByTime(10_000);
  expect(await initial.completion).toMatchObject({
    success: false,
    error: expect.stringContaining("exit was not confirmed"),
  });
});

function messageId(fake: FakeCodexTransport, method: string) {
  const params = fake.requests.findLast((request) => request.method === method)
    ?.params as Record<string, unknown>;
  return params.clientUserMessageId;
}

test("a recorded steer survives a lost acknowledgment without replay", async () => {
  const { fake, initial, queue } = await activeSession();
  await queue("First");
  const first = messageId(fake, "turn/steer");
  await queue("Second");
  const second = messageId(fake, "turn/steer");
  expect(first).not.toEqual(second);
  fake.item("item/completed", {
    type: "userMessage",
    id: "one",
    clientId: first,
  });
  fake.send({
    method: "turn/completed",
    params: {
      turn: {
        id: initial.turnId,
        status: "completed",
        itemsView: "full",
        items: [],
      },
    },
  });
  fake.completeAfterFailures = "Second done";
  expect(await initial.completion).toMatchObject({
    success: true,
    report: "Second done",
  });
  expect(messageId(fake, "turn/start")).toEqual(second);
  expect(
    fake.requests.findLast((r) => r.method === "turn/start")?.params,
  ).toMatchObject({ input: [{ type: "text", text: "Second" }] });
});

test("a missing steer reply is reconciled with recorded history before replay", async () => {
  const { fake, initial, send } = await activeSession();
  const clientId = messageId(fake, "turn/start");
  fake.item("item/completed", { type: "userMessage", id: "initial", clientId });
  const pending = Promise.withResolvers<void>();
  fake.onSteer = () => {
    pending.resolve();
    return true;
  };
  const receipt = send("Once");
  await pending.promise;
  fake.stdin.on("data", (line: string) => {
    const { method, id } = JSON.parse(line);
    if (method === "thread/turns/list")
      fake.send({
        id,
        result: {
          data: [
            {
              id: initial.turnId,
              itemsView: "full",
              items: [
                {
                  type: "userMessage",
                  clientId: messageId(fake, "turn/steer"),
                },
              ],
            },
          ],
        },
      });
  });
  fake.complete();
  expect((await receipt).mode).toBe("steered");
  expect((await initial.completion).success).toBe(true);
  expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(
    1,
  );
});

test("an acknowledged steer is carried when a full turn omits it", async () => {
  const { fake, initial, send } = await activeSession();
  const clientId = messageId(fake, "turn/start");
  await send("Carry");
  fake.completeAfterFailures = "Carried";
  fake.send({
    method: "turn/completed",
    params: {
      turn: {
        id: initial.turnId,
        status: "completed",
        itemsView: "full",
        items: [{ type: "userMessage", id: "initial", clientId }],
      },
    },
  });
  expect(await initial.completion).toMatchObject({
    success: true,
    report: "Carried",
  });
  expect(messageId(fake, "turn/start")).toEqual(messageId(fake, "turn/steer"));
});

test("stop after an acknowledgment reports unconfirmed delivery and never restarts", async () => {
  const { fake, initial, send } = await activeSession();
  await send("Accepted");
  await stopCodexSession(initial.threadId);
  expect(await initial.completion).toMatchObject({
    success: false,
    error: expect.stringContaining("before steer delivery was confirmed"),
  });
  expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(
    1,
  );
});

test("an incomplete history read cannot authorize replay", async () => {
  const { fake, initial, send } = await activeSession();
  fake.item("item/completed", {
    type: "userMessage",
    id: "initial",
    clientId: messageId(fake, "turn/start"),
  });
  await send("Accepted");
  fake.stdin.on("data", (line: string) => {
    const { method, id } = JSON.parse(line);
    if (method === "thread/turns/list")
      fake.send({
        id,
        result: {
          data: [{ id: initial.turnId, itemsView: "summary", items: [] }],
        },
      });
  });
  fake.complete();
  expect(await initial.completion).toMatchObject({
    success: false,
    error: expect.stringContaining("could not be confirmed"),
  });
  expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(
    1,
  );
});

test("interrupt never replays an unanswered steer as a new turn", async () => {
  const { fake, initial, send } = await activeSession();
  const pending = Promise.withResolvers<void>();
  fake.onSteer = () => {
    pending.resolve();
    return true;
  };
  const receipt = send("Do not restart");
  await pending.promise;
  await initial.interrupt();
  fake.complete();
  await expect(receipt).rejects.toThrow("cancelled");
  expect((await initial.completion).success).toBe(false);
  expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(
    1,
  );
});

test.each([
  ["no active turn to steer", true],
  ["No Active Turn To Steer", true],
  ["expected turn id turn-1 does not match active turn id turn-2", true],
  ["no active turn to steer", false],
  ["unrelated steer failure", false],
])("handles rejected steer %s (completion: %s)", async (message, settles) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const inputs: unknown[] = [];
  let completed = false;
  const send = (value: unknown) => stdout.write(`${JSON.stringify(value)}\n`);
  const complete = (id: string, text: string) =>
    send({
      method: "turn/completed",
      params: {
        turn: {
          id,
          status: "completed",
          items: [{ type: "agentMessage", text }],
        },
      },
    });
  let buffered = "";
  stdin.on("data", (chunk) => {
    buffered += chunk.toString();
    while (buffered.includes("\n")) {
      const index = buffered.indexOf("\n");
      const request = JSON.parse(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
      if (typeof request.id !== "number") continue;
      let result: unknown = {};
      switch (request.method) {
        case "thread/start":
          result = { thread: { id: "thread-race" } };
          break;
        case "turn/start":
          inputs.push(request.params.input);
          if (inputs.length > 1) expect(completed).toBe(true);
          result = { turn: { id: `turn-${inputs.length}` } };
          break;
        case "turn/steer":
          send({ id: request.id, error: { code: -32600, message } });
          if (settles)
            setTimeout(() => {
              completed = true;
              complete("turn-1", "Original result");
            }, 10);
          continue;
      }
      send({ id: request.id, result });
    }
  });
  const options = { parentAgentId: "parent", cwd: "/repo" };
  const initial = await startCodexTurn(
    { ...options, prompt: "Initial" },
    { createTransport: () => ({ stdin, stdout }) },
  );
  const delivery = sendCodexMessage({
    ...options,
    threadId: initial.threadId,
    prompt: "Follow-up",
  });
  if (!settles) {
    await expect(delivery).rejects.toThrow(message);
    expect(inputs).toHaveLength(1);
    complete("turn-1", "Original result");
    expect(await initial.completion).toMatchObject({
      success: true,
      report: "Original result",
    });
    return;
  }
  const receipt = await delivery;
  expect(receipt).toMatchObject({ mode: "new_turn", turnId: "turn-2" });
  expect(inputs).toEqual([
    [
      {
        type: "text",
        text: "Initial\n\n<system-reminder>Session ID: thread-race</system-reminder>",
      },
    ],
    [{ type: "text", text: "Follow-up" }],
  ]);
  expect(await initial.completion).toMatchObject({
    success: true,
    report: "Original result",
  });
  complete("turn-2", "Follow-up result");
  expect(await receipt.completion).toMatchObject({
    success: true,
    report: "Follow-up result",
  });
});
