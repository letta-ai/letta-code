import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLock,
  addTask as addSync,
  getCronFilePath,
  readCronFile as readSync,
  updateTask as updateSync,
} from "./cron-file.test-helpers";
import {
  CRON_LOCK_NAME,
  OWNER_FILE,
  reapStaleCronLock,
  withCronLock,
} from "./cron-lock";
import {
  addTask,
  claimSchedulerLease,
  editCronStore,
  getTask,
  refreshSchedulerLease,
  releaseSchedulerLease,
  updateTask,
} from "./cron-store";

import { fireShadowCronTask } from "./shadow-scheduler";

const previous = process.env.LETTA_HOME;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cron-store-"));
  process.env.LETTA_HOME = root;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.LETTA_HOME;
  else process.env.LETTA_HOME = previous;
  await rm(root, { recursive: true, force: true });
});

const input = {
  agent_id: "agent",
  name: "reminder",
  description: "",
  cron: "0 * * * *",
  recurring: true,
  prompt: "check in",
};

test("sync and async writers round-trip v1 and unknown task fields", async () => {
  const id = (await addTask(input)).task.id;
  updateSync(id, (task) => Object.assign(task, { extension: { v: 1 } }));
  await updateTask(id, (task) => {
    task.name = "edited";
  });
  expect(readSync().tasks[0]).toMatchObject({
    name: "edited",
    extension: { v: 1 },
  });
  expect(await getTask(addSync(input).task.id)).toMatchObject({
    prompt: "check in",
  });
});

test.each(["{", '{"version":2,"tasks":[]}', '{"version":1,"tasks":{}}'])(
  "refuses to overwrite an unreadable or unsupported file %s",
  async (raw) => {
    await writeFile(getCronFilePath(), raw);
    await expect(addTask(input)).rejects.toThrow();
    expect(await readFile(getCronFilePath(), "utf8")).toBe(raw);
  },
);

test("two stale readers cannot rename the replacement holder", async () => {
  const path = join(root, CRON_LOCK_NAME);
  await mkdir(path);
  await writeFile(
    join(path, OWNER_FILE),
    JSON.stringify({ pid: 2_000_000_000, token: "dead", acquired_at: 1 }),
  );
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const slow = reapStaleCronLock(path, async () => {
    checked.resolve();
    await resume.promise;
  });
  await checked.promise;
  const fast = acquireLock();
  try {
    const before = await readFile(join(path, OWNER_FILE), "utf8");
    resume.resolve();
    await slow.catch((error) => {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
    });
    expect(await readFile(join(path, OWNER_FILE), "utf8")).toBe(before);
  } finally {
    fast.release();
  }
  await withCronLock(root, async () => {
    expect(JSON.parse(await readFile(join(path, OWNER_FILE), "utf8")).pid).toBe(
      process.pid,
    );
  });
});

test("a scoped heartbeat ignores a held writer lock and repairs a stripped scoped row", async () => {
  const lease = await claimSchedulerLease("cloud");
  const lock = acquireLock();
  try {
    expect(
      await refreshSchedulerLease(lease.token, "cloud", lease.tombstoneToken),
    ).toBe(true);
  } finally {
    lock.release();
  }
  const { scheduler_owners: _scoped, ...legacy } = readSync();
  await writeFile(getCronFilePath(), JSON.stringify(legacy));
  expect(
    await refreshSchedulerLease(lease.token, "cloud", lease.tombstoneToken),
  ).toBe(true);
  expect(readSync().scheduler_owners.cloud?.token).toBe(lease.token);
  const peer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {claimSchedulerLease} from "./src/cron/cron-file.test-helpers";
    try { claimSchedulerLease("all"); throw new Error("unexpected lease"); } catch(e) { if (!String(e).includes("Scoped scheduler lease held")) throw e; }
  `,
    ],
    {
      env: { ...process.env, LETTA_HOME: root },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const stderr = await new Response(peer.stderr).text();
  expect({ status: await peer.exited, stderr }).toEqual({
    status: 0,
    stderr: "",
  });
  await releaseSchedulerLease(lease.token, "cloud");
  expect(readSync().scheduler_owner).toBeNull();
});

test("an empty stale directory filled by a live owner at the removal boundary is preserved", async () => {
  const lock = join(root, CRON_LOCK_NAME);
  const live = { pid: process.pid, token: "live", acquired_at: Date.now() };
  await mkdir(lock);
  await fs.utimes(lock, 1, 1);
  await reapStaleCronLock(lock, () =>
    writeFile(join(lock, OWNER_FILE), JSON.stringify(live), { flag: "wx" }),
  );
  expect(JSON.parse(await readFile(join(lock, OWNER_FILE), "utf8"))).toEqual(
    live,
  );
});

test("a displaced async writer cannot publish its staged file after the ownership check", async () => {
  const { task } = await addTask(input);
  const lock = join(root, CRON_LOCK_NAME);
  const prepared = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const original = fs.rename;
  const renames = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === getCronFilePath()) {
      prepared.resolve();
      await proceed.promise;
    }
    return original(from, to);
  });
  const stale = updateTask(task.id, (current) => {
    current.name = "stale draft";
  });
  try {
    await prepared.promise;
    await original(lock, join(root, "displaced"));
    updateSync(task.id, (current) => {
      current.name = "new owner";
    });
    proceed.resolve();
    await expect(stale).rejects.toThrow();
    expect((await getTask(task.id))?.name).toBe("new owner");
  } finally {
    proceed.resolve();
    renames.mockRestore();
    await stale.catch(() => {});
  }
});

test("a TUI fire waits for an in-process writer and rechecks the schedule it published", async () => {
  const due = new Date();
  const { task } = await addTask({
    ...input,
    recurring: false,
    scheduled_for: due,
  });
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const writer = editCronStore(async (draft) => {
    const current = draft.data.tasks[0];
    if (!current) throw new Error("Missing task");
    held.resolve();
    await resume.promise;
    current.status = "paused";
    draft.changed = true;
  });
  await held.promise;
  let enqueued = 0;
  const shadow = fireShadowCronTask(task.id, due, () => {
    enqueued++;
  });
  resume.resolve();
  await Promise.all([writer, shadow]);
  expect(enqueued).toBe(0);
  expect(await getTask(task.id)).toMatchObject({
    status: "paused",
    fire_count: 0,
  });
});

test("scoped leases survive a legacy writer and keep the all-schedules owner fenced", async () => {
  const cloud = await claimSchedulerLease("cloud");
  const local = await claimSchedulerLease("local");
  const legacy = readSync();
  await writeFile(
    getCronFilePath(),
    JSON.stringify({
      version: 1,
      tasks: legacy.tasks,
      scheduler_owner: legacy.scheduler_owner,
    }),
  );
  expect(await refreshSchedulerLease(cloud.token, "cloud")).toBe(true);
  expect(
    await refreshSchedulerLease(local.token, "local", cloud.tombstoneToken),
  ).toBe(true);
  const restored = readSync();
  expect(restored.scheduler_owners.cloud?.token).toBe(cloud.token);
  expect(restored.scheduler_owners.local?.token).toBe(local.token);
  expect(restored.scheduler_owner?.token).toBe(cloud.token);
  await expect(claimSchedulerLease("all")).rejects.toThrow();
});

test("invalid schedule edits preserve the persisted task", async () => {
  const { task } = await addTask(input);
  const before = await readFile(getCronFilePath(), "utf8");
  await expect(
    updateTask(task.id, (draft) => {
      draft.cron = "0 0 */32 * *";
    }),
  ).rejects.toThrow();
  expect(await readFile(getCronFilePath(), "utf8")).toBe(before);
});
