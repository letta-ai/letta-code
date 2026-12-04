import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addTask,
  deleteTask,
  getTask,
  pauseTask,
} from "./cron-file.test-helpers";
import {
  type CronOccurrence,
  type CronOccurrenceLog,
  createCronFire,
  cronOccurrenceId,
} from "./cron-fire";
import { editCronStore, resumeTask, updateTask } from "./cron-store";
import { handleMissedOneShot } from "./scheduler";

let dir: string;
const previousHome = process.env.LETTA_HOME;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cron-fire-"));
  process.env.LETTA_HOME = dir;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.LETTA_HOME;
  else process.env.LETTA_HOME = previousHome;
  await rm(dir, { recursive: true, force: true });
});

function oneOff(): CronOccurrence {
  const at = new Date();
  const task = addTask({
    name: "wake",
    prompt: "remember",
    description: "",
    cron: "* * * * *",
    agent_id: "agent",
    conversation_id: "conversation",
    recurring: false,
    scheduled_for: at,
  }).task;
  return {
    id: cronOccurrenceId(task.id, at, "automatic"),
    taskId: task.id,
    agentId: task.agent_id,
    conversationId: task.conversation_id,
    text: task.prompt,
    at: at.toISOString(),
    trigger: "automatic",
  };
}

type Turn = { prompts: string[] };
function journal() {
  const rows = new Map<string, CronOccurrence>();
  const turns = new Map<string, Turn>();
  const log: CronOccurrenceLog<Turn> = {
    async claim(batch) {
      const ids: string[] = [];
      for (const row of batch) {
        if (rows.has(row.id) || turns.has(row.id)) continue;
        rows.set(row.id, row);
        ids.push(row.id);
      }
      return ids;
    },
    async claimed() {
      return [...rows.values()];
    },
    async started(ids, turn) {
      for (const id of ids) {
        expect(rows.delete(id)).toBe(true);
        turns.set(id, turn);
      }
    },
    async drop(ids) {
      for (const id of ids) rows.delete(id);
    },
  };
  return { rows, turns, log };
}

test.each(["claimed", "enqueued", "projected", "started"] as const)(
  "restart after %s hands one prompt to a turn and counts one fire",
  async (cut) => {
    const row = oneOff();
    const { rows, turns, log } = journal();
    const turn = { prompts: [row.text] };
    const crash = () => {
      throw new Error("crash");
    };
    let memory: string[] = [];
    const create = (inject: boolean) =>
      createCronFire<Turn>({
        log: {
          ...log,
          async claim(batch) {
            const ids = await log.claim(batch);
            if (inject && cut === "claimed") crash();
            return ids;
          },
          async started(ids, turn) {
            await log.started(ids, turn);
            if (inject && cut === "started") crash();
          },
        },
        accepts: () => true,
        enqueue(occurrence) {
          memory.push(occurrence.id);
          if (inject && cut === "enqueued") crash();
          return true;
        },
        projected() {
          if (inject && cut === "projected") crash();
        },
        skipped: async () => {
          throw new Error("Unexpected skip");
        },
      });
    const before = create(true);
    if (cut === "started") {
      await before.submit([row]);
      await expect(before.started(memory, turn)).rejects.toThrow("crash");
    } else {
      await expect(before.submit([row])).rejects.toThrow("crash");
    }
    expect(getTask(row.taskId)?.fire_count).toBe(
      cut === "claimed" || cut === "enqueued" ? 0 : 1,
    );
    memory = [];
    const after = create(false);
    await after.recover();
    await after.recover();
    expect(memory).toEqual(cut === "started" ? [] : [row.id]);
    if (memory.length) await after.started(memory, turn);
    await after.submit([row]);
    expect(rows.size).toBe(0);
    expect([...turns]).toEqual([[row.id, turn]]);
    expect(getTask(row.taskId)).toMatchObject({
      status: "fired",
      fire_count: 1,
      last_occurrence_id: row.id,
    });
  },
);

test("27 simultaneous fires share one lock acquisition and durable claim", async () => {
  const due = Array.from({ length: 27 }, oneOff);
  const { log } = journal();
  let locks = 0;
  const claims: number[] = [];
  const enqueued: string[] = [];
  const fire = createCronFire<Turn>({
    log: {
      ...log,
      async claim(rows) {
        claims.push(rows.length);
        return log.claim(rows);
      },
    },
    transaction: (fn) => {
      locks++;
      return editCronStore(fn);
    },
    accepts: () => true,
    enqueue(row) {
      enqueued.push(row.id);
      return true;
    },
    projected: () => {},
    skipped: async () => {},
  });
  await Promise.all(due.map((row) => fire.submit([row])));
  expect(locks).toBe(1);
  expect(claims).toEqual([27]);
  expect(enqueued).toEqual(due.map((row) => row.id));
  expect(due.map((row) => getTask(row.taskId)?.fire_count)).toEqual(
    due.map(() => 1),
  );
});

test("a fire submitted during publication uses the same lock cycle", async () => {
  const first = oneOff(),
    second = oneOff();
  const publishing = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let locks = 0;
  const fire = createCronFire<Turn>({
    transaction: (fn) => {
      locks++;
      return editCronStore((draft, publish) =>
        fn(draft, async () => {
          publishing.resolve();
          await resume.promise;
          await publish();
        }),
      );
    },
    accepts: () => true,
    enqueue: () => true,
    projected: () => {},
    skipped: async () => {},
  });
  const a = fire.submit([first]);
  await publishing.promise;
  const b = fire.submit([second]);
  resume.resolve();
  await Promise.all([a, b]);
  expect(locks).toBe(1);
  expect(getTask(first.taskId)?.fire_count).toBe(1);
  expect(getTask(second.taskId)?.fire_count).toBe(1);
});

test("retrying a failed projection reuses the queued one-off after a peer manually fires it", async () => {
  const row = oneOff();
  const { log, turns } = journal();
  const enqueued: string[] = [];
  let fail = true;
  const fire = createCronFire<Turn>({
    log,
    transaction: (operation) =>
      editCronStore((draft, publish) =>
        operation(draft, async () => {
          if (fail) {
            fail = false;
            throw new Error("projection failed");
          }
          await publish();
        }),
      ),
    accepts: () => true,
    enqueue: (occurrence) => {
      enqueued.push(occurrence.id);
      return true;
    },
    projected: () => {},
    skipped: async () => {},
  });
  await expect(fire.submit([row])).rejects.toThrow("projection failed");
  const manual = {
    ...row,
    trigger: "manual" as const,
    id: cronOccurrenceId(row.taskId, new Date(), "manual"),
  };
  const peer = createCronFire({
    accepts: () => true,
    enqueue: () => true,
    projected: () => {},
    skipped: async () => {},
  });
  await peer.submit([manual]);
  await fire.recover();
  await fire.started([row.id], { prompts: [row.text] });
  expect(enqueued).toEqual([row.id]);
  expect(turns.size).toBe(1);
  expect(getTask(row.taskId)).toMatchObject({
    status: "fired",
    fire_count: 2,
    last_occurrence_id: row.id,
  });
});

test("recovery projects multiple manual claims in order even when restored by key", async () => {
  const base = oneOff();
  const { log } = journal();
  const manual = () => ({
    ...base,
    trigger: "manual" as const,
    id: cronOccurrenceId(base.taskId, new Date(), "manual"),
  });
  const a = manual(),
    b = { ...manual(), previousOccurrenceId: a.id };
  await log.claim([a, b]);
  const ids: string[] = [];
  const fire = createCronFire({
    log: { ...log, claimed: async () => [b, a] },
    accepts: () => true,
    enqueue(row) {
      ids.push(row.id);
      return true;
    },
    skipped: async () => {},
    projected: () => {},
  });
  await fire.recover();
  expect(ids).toEqual([a.id, b.id]);
  expect(getTask(base.taskId)).toMatchObject({
    fire_count: 2,
    last_manual_occurrence_id: b.id,
  });
});

test("recovery drops pending occurrences of deleted and paused tasks", async () => {
  const { log, rows } = journal();
  const paused = oneOff(),
    deleted = oneOff();
  await log.claim([paused, deleted]);
  pauseTask(paused.taskId);
  deleteTask(deleted.taskId);
  const skipped: string[] = [];
  const fire = createCronFire<Turn>({
    log,
    accepts: () => true,
    enqueue: () => {
      throw new Error("Unexpected enqueue");
    },
    projected: () => {},
    skipped: async (row) => {
      skipped.push(row.id);
    },
  });
  await fire.recover();
  expect(skipped).toEqual([paused.id, deleted.id]);
  expect(rows.size).toBe(0);
});

test("manual occurrences have distinct IDs and preserve paused one-offs", async () => {
  const first = oneOff();
  pauseTask(first.taskId);
  const { log } = journal();
  const fire = createCronFire<Turn>({
    log,
    accepts: () => true,
    enqueue: () => true,
    projected: () => {},
    skipped: async () => {},
  });
  const manual = () => ({
    ...first,
    trigger: "manual" as const,
    id: cronOccurrenceId(first.taskId, new Date(first.at), "manual"),
  });
  const a = manual(),
    b = manual();
  await fire.submit([a, b]);
  await fire.started([b.id], { prompts: [b.text] });
  expect(getTask(first.taskId)).toMatchObject({
    status: "paused",
    fire_count: 2,
    last_manual_occurrence_id: b.id,
  });
  expect(a.id).toStartWith(`${first.taskId}@manual:`);
  expect(a.id).not.toBe(b.id);
});

test("an admitted manual fire of a paused task survives replay", async () => {
  const base = oneOff();
  pauseTask(base.taskId);
  const row = {
    ...base,
    id: cronOccurrenceId(base.taskId, new Date(), "manual"),
    trigger: "manual" as const,
  };
  const { log, turns } = journal();
  const queued: string[] = [];
  const machine = () =>
    createCronFire({
      log,
      accepts: () => true,
      enqueue: (r) => {
        queued.push(r.id);
        return true;
      },
      skipped: async () => {
        throw new Error("Unexpected skip");
      },
      projected: () => {},
    });
  expect((await machine().submit([row])).has(row.id)).toBe(true);
  queued.length = 0;
  const next = machine();
  await next.recover();
  await next.started(queued, { prompts: [row.text] });
  expect([...turns.keys()]).toEqual([row.id]);
  expect(getTask(row.taskId)).toMatchObject({
    status: "paused",
    fire_count: 1,
  });
});

test("a manual fire preserves the automatic minute across a restart without a journal", async () => {
  const row = oneOff();
  await updateTask(row.taskId, (t) => {
    t.recurring = true;
  });
  const manual = {
    ...row,
    id: cronOccurrenceId(row.taskId, new Date(), "manual"),
    trigger: "manual" as const,
  };
  const ids: string[] = [];
  const machine = () =>
    createCronFire({
      accepts: () => true,
      enqueue: (r) => {
        ids.push(r.id);
        return true;
      },
      skipped: async () => {},
      projected: () => {},
    });
  const before = machine();
  await before.submit([row]);
  await before.submit([manual]);
  await machine().submit([row]);
  expect(ids).toEqual([row.id, manual.id]);
  expect(getTask(row.taskId)).toMatchObject({
    fire_count: 2,
    last_occurrence_id: row.id,
    last_manual_occurrence_id: manual.id,
  });
});

test.each(["snapshot", "claimed"] as const)(
  "a rescheduled one-off rejects the old %s and missed preflight",
  async (cut) => {
    const row = oneOff();
    const snapshot = getTask(row.taskId);
    if (!snapshot) throw new Error("Missing task");
    const { log, rows } = journal();
    const tomorrow = new Date(Date.parse(row.at) + 86_400_000);
    if (cut === "claimed") await log.claim([row]);
    pauseTask(row.taskId);
    expect((await resumeTask(row.taskId, tomorrow)).success).toBe(true);
    const ids: string[] = [];
    const fire = createCronFire({
      log,
      accepts: () => true,
      enqueue: (r) => {
        ids.push(r.id);
        return true;
      },
      skipped: async () => {},
      projected: () => {},
    });
    await fire.submit([row]);
    await fire.recover();
    expect(rows.size).toBe(0);
    expect(ids).toEqual([]);
    expect(
      await handleMissedOneShot(
        snapshot,
        new Date(Date.parse(row.at) + 600_000),
      ),
    ).toBe(false);
    expect(getTask(row.taskId)).toMatchObject({
      status: "active",
      scheduled_for: tomorrow.toISOString(),
      fire_count: 0,
      missed_count: 0,
    });
  },
);

test("failed legacy publication withdraws every enqueue and permits a fresh retry", async () => {
  const rows = [oneOff(), oneOff()];
  const enqueued: string[] = [];
  let fail = true;
  const fire = createCronFire({
    transaction: (operation) =>
      editCronStore((draft, publish) =>
        operation(draft, async () => {
          if (fail) throw new Error("publication failed");
          await publish();
        }),
      ),
    accepts: () => true,
    enqueue(row) {
      enqueued.push(row.id);
      return true;
    },
    withdraw(row) {
      expect(enqueued).toContain(row.id);
      enqueued.splice(enqueued.indexOf(row.id), 1);
    },
    projected: () => {},
    skipped: async () => {},
  });
  await expect(fire.submit(rows)).rejects.toThrow("publication failed");
  expect(enqueued).toEqual([]);
  expect(rows.map((row) => getTask(row.taskId)?.fire_count)).toEqual([0, 0]);
  fail = false;
  await fire.submit(rows);
  expect(enqueued).toEqual(rows.map((row) => row.id));
  expect(rows.map((row) => getTask(row.taskId)?.fire_count)).toEqual([1, 1]);
});

test.skipIf(process.platform === "win32")(
  "directory fsync failure after rename preserves and dispatches a legacy one-off exactly once",
  async () => {
    const row = oneOff();
    const queued = new Set<string>();
    const dispatched: string[] = [];
    const fire = createCronFire({
      accepts: () => true,
      enqueue(row) {
        queued.add(row.id);
        return true;
      },
      withdraw: (row) => {
        queued.delete(row.id);
      },
      projected(row) {
        expect(queued.delete(row.id)).toBe(true);
        dispatched.push(row.id);
      },
      skipped: async () => {},
    });
    const original = fs.open;
    const failure = Object.assign(new Error("directory fsync failed"), {
      code: "EIO",
    });
    let injected = false;
    const open = spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await original(...args);
      if (
        !injected &&
        args[0] === dir &&
        getTask(row.taskId)?.status === "fired"
      ) {
        injected = true;
        spyOn(handle, "sync").mockRejectedValueOnce(failure);
      }
      return handle;
    });
    try {
      await expect(fire.submit([row])).rejects.toThrow(failure.message);
      expect(injected).toBe(true);
      await fire.submit([row]);
      expect(getTask(row.taskId)).toMatchObject({
        status: "fired",
        fire_count: 1,
      });
      expect(dispatched).toEqual([row.id]);
    } finally {
      open.mockRestore();
    }
  },
);
