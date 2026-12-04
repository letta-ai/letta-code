import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  type CronOccurrence,
  type CronOccurrenceLog,
  createCronFire,
  cronOccurrenceId,
} from "@/cron/cron-fire";
import { addTask, getTask } from "@/cron/cron-store";
import { handleQueueCommand } from "./commands/queue";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { getConversationPermissionModeState } from "./permission-mode";
import { scheduleQueuePump } from "./queue";
import { setActiveRuntime } from "./runtime";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import { createQueuedTurnConsumer } from "./turn-finalizer";
import { prepareListenerTurn } from "./turn-setup";
import type { CronTurnStart, IncomingMessage } from "./types";

const priorHome = process.env.LETTA_HOME;
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "listener-cron-queue-"));
  process.env.LETTA_HOME = directory;
});
afterEach(async () => {
  setActiveRuntime(null);
  if (priorHome === undefined) delete process.env.LETTA_HOME;
  else process.env.LETTA_HOME = priorHome;
  await rm(directory, { recursive: true, force: true });
});

async function fixture(
  beforeDrop?: () => Promise<void>,
  beforeStart?: () => Promise<void>,
) {
  const due = new Date();
  const scope = { agent_id: "agent", conversation_id: "conversation" };
  const { task } = await addTask({
    ...scope,
    name: "reminder",
    cron: "* * * * *",
    description: "",
    prompt: "check in",
    recurring: false,
    scheduled_for: due,
  });
  const row: CronOccurrence = {
    taskId: task.id,
    agentId: task.agent_id,
    conversationId: task.conversation_id,
    id: cronOccurrenceId(task.id, due, "automatic"),
    trigger: "automatic",
    at: due.toISOString(),
    text: task.prompt,
  };
  const rows = new Map<string, CronOccurrence>();
  const turns: CronTurnStart[] = [];
  const interrupted: string[] = [];
  const log: CronOccurrenceLog<CronTurnStart> = {
    async claim(batch) {
      const fresh = batch.filter((r) => !rows.has(r.id));
      for (const r of fresh) rows.set(r.id, r);
      return fresh.map((r) => r.id);
    },
    claimed: async () => [...rows.values()],
    async started(ids, turn) {
      await beforeStart?.();
      for (const id of ids) expect(rows.delete(id)).toBe(true);
      turns.push(turn);
    },
    async drop(ids, reason) {
      await beforeDrop?.();
      if (reason === "interrupted") interrupted.push(...ids);
      for (const id of ids) rows.delete(id);
    },
  };
  const start = () => {
    const listener = createRuntime();
    setActiveRuntime(listener);
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    const queue = runtime.queueRuntime;
    const fire = createCronFire({
      log,
      canStart: ({ runtime, lease }) =>
        runtime.turnLifecycle.isCurrent(lease) && !lease.signal.aborted,
      accepts: () => true,
      projected: () => {},
      skipped: async () => {},
      enqueue: (r) =>
        !!queue.enqueue(
          {
            kind: "cron_prompt",
            source: "cron",
            agentId: r.agentId,
            conversationId: r.conversationId,
            cronTaskId: r.taskId,
            cronOccurrenceId: r.id,
            text: r.text,
          },
          { preserveExisting: true },
        ),
    });
    listener.cronOccurrences = fire;
    const responses: unknown[] = [];
    const remove = (id: string) =>
      handleQueueCommand(
        {
          type: "remove_queue_item",
          item_id: id,
          request_id: "remove",
          runtime: scope,
        },
        {
          listener,
          socket: {} as WebSocket,
          getOrCreateScopedRuntime,
          processQueuedTurn: async () => {},
          opts: {
            connectionId: "conn",
            wsUrl: "",
            deviceId: "device",
            connectionName: "test",
            onConnected() {},
            onDisconnected() {},
            onError() {},
          },
          safeSocketSend: (_socket, payload) => {
            responses.push(payload);
            return true;
          },
        },
      );
    return { runtime, fire, queue, remove, responses };
  };
  const live = start();
  await live.fire.submit([row]);
  return { task, row, log, turns, interrupted, start, ...live };
}

test("a buffer eviction releases a claimed one-off for the next recovery in the same listener", async () => {
  const { task, row, queue, fire, runtime, turns } = await fixture();
  for (let n = 0; n < 100; n++)
    queue.enqueue({ kind: "message", source: "user", content: "message" });
  expect(queue.peek().some((item) => item.kind === "cron_prompt")).toBe(false);
  queue.tryDequeue(null);
  await fire.recover();
  await fire.recover();
  expect(queue.peek()).toMatchObject([
    { kind: "cron_prompt", cronOccurrenceId: row.id },
  ]);
  queue.tryDequeue(null);
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  await fire.started([row.id], {
    runtime,
    lease,
    message: {
      type: "message",
      messages: [{ role: "user", content: row.text }],
    },
  });
  await fire.recover();
  expect(turns).toHaveLength(1);
  expect(queue.length).toBe(0);
  expect((await getTask(task.id))?.fire_count).toBe(1);
});

test("a dequeued batch that returns before transferring turn ownership remains recoverable", async () => {
  const { fire, queue, row, runtime, task } = await fixture();
  const consumed: string[] = [];
  scheduleQueuePump(
    runtime,
    { kind: "local", isOpen: () => true, bufferedAmount: 0, send() {} },
    {
      connectionId: "conn",
      deviceId: "device",
      connectionName: "test",
      wsUrl: "",
      onConnected() {},
      onDisconnected() {},
      onError() {},
    },
    async (message) => {
      consumed.push(...(message.cronOccurrenceIds ?? []));
    },
  );
  await runtime.messageQueue;
  expect(consumed).toEqual([row.id]);
  expect(queue.length).toBe(0);
  await fire.recover();
  expect(queue.peek()).toMatchObject([{ cronOccurrenceId: row.id }]);
  expect((await getTask(task.id))?.fire_count).toBe(1);
});

test.each([true, false])(
  "explicit removal waits for its durable drop (committed = %s)",
  async (committed) => {
    const dropping = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const live = await fixture(async () => {
      dropping.resolve();
      await finish.promise;
      if (!committed) throw new Error("drop failed");
    });
    const item = live.queue.peek()[0];
    if (!item) throw new Error("Missing cron queue item");
    const removal = live.remove(item.id);
    await dropping.promise;
    await live.fire.recover();
    expect(live.responses).toBeEmpty();
    expect(live.queue.length).toBe(0);
    finish.resolve();
    await removal;
    expect(live.responses).toMatchObject([{ success: committed }]);
    await live.fire.recover();
    expect(live.queue.length).toBe(committed ? 0 : 1);
    const restarted = live.start();
    await restarted.fire.recover();
    expect(restarted.queue.length).toBe(committed ? 0 : 1);
    expect((await getTask(live.task.id))?.fire_count).toBe(1);
  },
);

test.each(["cancelled", "shutdown"] as const)(
  "clearing the queue for %s preserves the correct restart disposition",
  async (reason) => {
    const live = await fixture();
    await live.queue.clear(reason);
    const restarted = live.start();
    await restarted.fire.recover();
    expect(restarted.queue.length).toBe(reason === "cancelled" ? 0 : 1);
    expect((await getTask(live.task.id))?.fire_count).toBe(1);
  },
);

test.each(["before start", "initial turn", "continuation"] as const)(
  "settles a cron occurrence correctly when its lease changes at %s",
  async (phase) => {
    const entered = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    let failDrop = phase === "continuation";
    const { fire, runtime, row, queue, log, turns, interrupted } =
      await fixture(
        async () => {
          if (!failDrop) return;
          failDrop = false;
          throw new Error("drop failed");
        },
        async () => {
          entered.resolve();
          await commit.promise;
        },
      );
    queue.tryDequeue(null);
    const workingDirectory = process.cwd();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory,
    });
    const message: IncomingMessage = {
      type: "message",
      messages: [{ role: "user", content: row.text }],
      cronOccurrenceIds: [row.id],
    };

    const replaceLease = () => {
      runtime.turnLifecycle.reset();
      return runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory,
      });
    };
    if (phase === "before start") {
      const successor = replaceLease();
      await expect(
        fire.started([row.id], { message, runtime, lease }),
      ).rejects.toThrow("lease changed");
      await fire.recover();
      expect(queue.peek()).toMatchObject([{ cronOccurrenceId: row.id }]);
      expect(turns).toBeEmpty();
      expect(interrupted).toBeEmpty();
      expect(runtime.turnLifecycle.isCurrent(successor)).toBe(true);
      return;
    }

    const setup =
      phase === "initial turn"
        ? prepareListenerTurn({
            msg: message,
            runtime,
            agentId: row.agentId,
            conversationId: row.conversationId,
            workingDirectory,
            permissionModeState: getConversationPermissionModeState(
              runtime.listener,
              row.agentId,
              row.conversationId,
            ),
            turnLease: lease,
          })
        : createQueuedTurnConsumer({
            parkedInput: message,
            turnToolContextId: null,
            runtime,
            ownership: createTurnDurabilityOwnership(),
            interruptedRevisionRef: { current: undefined },
          }).onConsumeQueuedTurn(message);
    await entered.promise;
    const successor = replaceLease();
    commit.resolve();
    if (phase === "initial turn") {
      expect(await setup).toEqual({ kind: "interrupted" });
    } else {
      await expect(setup).rejects.toThrow("drop failed");
    }
    await fire.recover();
    expect(turns).toHaveLength(1);
    expect(interrupted).toEqual([row.id]);
    expect(await log.claimed()).toBeEmpty();
    expect(queue.length).toBe(0);
    expect(runtime.turnLifecycle.isCurrent(successor)).toBe(true);
  },
);
