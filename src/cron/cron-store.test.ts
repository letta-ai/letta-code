import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLock,
  addTask as addSync,
  getCronFilePath,
  readCronFile as readSync,
  updateTask as updateSync,
} from "./cron-file";
import {
  CRON_LOCK_NAME,
  OWNER_FILE,
  reapStaleCronLock,
  withCronLock,
} from "./cron-lock";
import {
  addTask,
  claimSchedulerLease,
  getTask,
  refreshSchedulerLease,
  releaseSchedulerLease,
  updateTask,
} from "./cron-store";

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
    import {claimSchedulerLease} from "./src/cron/cron-file";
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
