import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isLocalAgentId } from "@/agent/agent-id";
import { resolveGlobalStateDir } from "@/utils/settings-path";
import { leaseRules, ownerMatches } from "./cron-lease";
import {
  type AddTaskInput,
  type AddTaskResult,
  type CronDraft,
  type CronFileData,
  type CronSchedulerScope,
  type CronStateChangeResult,
  type CronTask,
  collectTasks,
  editTask,
  emptyFile,
  filterTasks,
  getCronFilePath,
  insertTask,
  NO_SCHEDULER_WARNING,
  normalizeCronFileData,
  pauseSchedule,
  projectTaskQueued,
  removeAgentTasks,
  removeTask,
  resumeSchedule,
  type SchedulerOwner,
} from "./cron-task-data";

export {
  type AddTaskInput,
  type AddTaskResult,
  type CancelReason,
  type CronRunOutcome,
  type CronRunReason,
  type CronSchedulerScope,
  type CronStateChangeResult,
  type CronTask,
  type CronTaskStatus,
  computeJitter,
  getCronFilePath,
  type SchedulerOwner,
} from "./cron-task-data";

import { captureProcessIdentity, isProcessAlive } from "./process-identity";

export {
  __testOverrideReadProcessIdentity,
  isProcessAlive,
} from "./process-identity";

import {
  CRON_LOCK_NAME,
  type CronLockOwner,
  isCronLockPayload,
  OWNER_FILE,
  STALE_AGE_MS,
} from "./cron-lock";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 50;
function getLettaDir(): string {
  return resolveGlobalStateDir();
}

function getLockDirPath(): string {
  return join(getLettaDir(), CRON_LOCK_NAME);
}

export function readCronFile(): CronFileData {
  const path = getCronFilePath();
  if (!existsSync(path)) return emptyFile();
  try {
    const raw = readFileSync(path, "utf-8");
    const data = JSON.parse(raw) as CronFileData;
    if (data.version !== 1) return emptyFile();
    return normalizeCronFileData(data);
  } catch {
    return emptyFile();
  }
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } catch (error) {
    if (
      !["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  } finally {
    closeSync(fd);
  }
}

function writeCronFile(
  data: CronFileData,
  lock: ReturnType<typeof acquireCronLock>,
): void {
  const path = getCronFilePath();
  const tmp = join(lock.directory, `crons.json.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), {
      flag: "wx",
      flush: true,
    });
    lock.assertOwner();
    renameSync(tmp, path);
    syncDirectory(dirname(path));
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readLockOwner(lockDir: string): CronLockOwner | null | undefined {
  try {
    const raw = readFileSync(join(lockDir, OWNER_FILE), "utf-8");
    return JSON.parse(raw) as CronLockOwner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function reapStaleLock(lock: string): boolean {
  const observed = statSync(lock, { bigint: true });
  const prior = readLockOwner(lock);
  if (
    Date.now() - (prior?.acquired_at ?? Number(observed.mtimeMs)) <=
      STALE_AGE_MS ||
    (prior && isProcessAlive(prior.pid, prior))
  )
    return false;
  if (prior === undefined) {
    rmdirSync(lock);
    syncDirectory(dirname(lock));
    return true;
  }
  const retired = `${lock}.stale-${observed.dev}-${observed.ino}`;
  const pin = `.reap-${randomUUID()}`;
  writeFileSync(join(lock, pin), "", { flag: "wx" });
  try {
    const current = statSync(lock, { bigint: true });
    if (
      current.ino !== observed.ino ||
      current.dev !== observed.dev ||
      readLockOwner(lock)?.token !== prior?.token
    )
      return false;
    renameSync(lock, retired);
    syncDirectory(dirname(lock));
    for (const name of readdirSync(retired).filter(isCronLockPayload)) {
      rmSync(join(retired, name), { force: true });
    }
    return true;
  } finally {
    for (const dir of [lock, retired]) rmSync(join(dir, pin), { force: true });
    try {
      rmdirSync(retired);
    } catch {}
  }
}

export interface LockHandle {
  release(): void;
}

function acquireCronLock() {
  const lock = getLockDirPath();
  const dir = dirname(lock);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const token = randomUUID();
  const candidate = `${lock}.owner-${token}`;
  const identity: CronLockOwner = {
    pid: process.pid,
    token,
    acquired_at: Date.now(),
    ...captureProcessIdentity(process.pid),
  };
  const handle = {
    directory: lock,
    assertOwner() {
      if (readLockOwner(lock)?.token !== token)
        throw new Error("Cron lock ownership changed");
    },
    release() {
      if (readLockOwner(lock)?.token !== token) return;
      const released = `${lock}.released-${token}`;
      renameSync(lock, released);
      syncDirectory(dir);
      rmSync(released, { recursive: true, force: true });
    },
  };
  try {
    writeFileSync(candidate, JSON.stringify(identity), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    while (Date.now() < deadline) {
      try {
        mkdirSync(lock, { mode: 0o700 });
        linkSync(candidate, join(lock, OWNER_FILE));
      } catch (error) {
        if (
          !["EEXIST", "ENOENT"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        try {
          if (reapStaleLock(lock)) continue;
        } catch (error) {
          if (
            !["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            throw error;
        }
        const sleepMs = Math.min(
          LOCK_RETRY_MS + Math.random() * LOCK_RETRY_MS,
          deadline - Date.now(),
        );
        if (sleepMs > 0)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
        continue;
      }
      try {
        syncDirectory(lock);
        syncDirectory(dir);
        handle.assertOwner();
        return handle;
      } catch (error) {
        handle.release();
        throw error;
      }
    }
    throw new Error("Failed to acquire crons.lock — timed out after 5s");
  } finally {
    try {
      rmSync(candidate, { force: true, maxRetries: 3 });
    } catch {}
  }
}

export function acquireLock(): LockHandle {
  return { release: acquireCronLock().release };
}

function withOwnedLock<T>(
  fn: (lock: ReturnType<typeof acquireCronLock>) => T,
): T {
  const lock = acquireCronLock();
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}

export function withLock<T>(fn: () => T): T {
  return withOwnedLock(() => fn());
}

function editCronFile<T>(edit: (draft: CronDraft) => T): T {
  return withOwnedLock((lock) => {
    const draft = { data: readCronFile(), changed: false };
    const result = edit(draft);
    if (draft.changed) writeCronFile(draft.data, lock);
    return result;
  });
}

export function addTask(input: AddTaskInput): AddTaskResult {
  return editCronFile((draft) => {
    const data = draft.data;
    const task = insertTask(draft, input);
    let warning: string | undefined;
    if (
      !hasLiveSchedulerOwner(
        data,
        isLocalAgentId(input.agent_id) ? "local" : "cloud",
      )
    ) {
      warning = NO_SCHEDULER_WARNING;
    }

    return { task, warning };
  });
}

export function listTasks(filters?: {
  agent_id?: string;
  conversation_id?: string;
}): CronTask[] {
  return filterTasks(readCronFile(), filters);
}

export function getTask(taskId: string): CronTask | null {
  const data = readCronFile();
  return data.tasks.find((t) => t.id === taskId) ?? null;
}

export function deleteTask(taskId: string): boolean {
  return editCronFile((draft) => removeTask(draft, taskId));
}

export function deleteAllTasks(agentId: string): number {
  return editCronFile((draft) => removeAgentTasks(draft, agentId));
}

function isLiveOwner(
  owner: SchedulerOwner | null | undefined,
): owner is SchedulerOwner {
  return Boolean(owner && isProcessAlive(owner.pid, owner));
}

function createSchedulerOwner(token: string): SchedulerOwner {
  return {
    pid: process.pid,
    token,
    started_at: new Date().toISOString(),
    ...captureProcessIdentity(process.pid),
  };
}

const leases = leaseRules(isLiveOwner);
export function hasLiveSchedulerOwner(
  ...args: Parameters<typeof leases.hasLiveSchedulerOwner>
): boolean {
  return leases.hasLiveSchedulerOwner(...args);
}
export function claimSchedulerLease(scope: CronSchedulerScope = "all"): string {
  return editCronFile((draft) =>
    leases.claim(
      draft,
      scope,
      createSchedulerOwner(randomBytes(4).toString("hex")),
    ),
  );
}
export function verifySchedulerLease(
  token: string,
  scope: CronSchedulerScope = "all",
): boolean {
  const data = readCronFile();
  const owner =
    scope === "all" ? data.scheduler_owner : data.scheduler_owners[scope];
  return ownerMatches(owner, token);
}

let failNextRefreshSchedulerLease = false;
let throwNextRefreshSchedulerLease = false;

export function __testFailNextRefreshSchedulerLease(fail = true): void {
  failNextRefreshSchedulerLease = fail;
}

export function __testThrowNextRefreshSchedulerLease(shouldThrow = true): void {
  throwNextRefreshSchedulerLease = shouldThrow;
}

export function refreshSchedulerLease(
  token: string,
  scope: CronSchedulerScope = "all",
  knownTombstoneToken?: string,
): boolean {
  return editCronFile((draft) => {
    if (throwNextRefreshSchedulerLease) {
      throwNextRefreshSchedulerLease = false;
      throw new Error("Failed to acquire crons.lock — timed out after 5s");
    }
    if (failNextRefreshSchedulerLease) {
      failNextRefreshSchedulerLease = false;
      return false;
    }
    return (
      leases.refresh(draft, token, scope, knownTombstoneToken, () =>
        createSchedulerOwner(token),
      ) === true
    );
  });
}

export function releaseSchedulerLease(
  token: string,
  scope: CronSchedulerScope = "all",
): void {
  editCronFile((draft) => leases.release(draft, token, scope));
}

export function updateTask(
  taskId: string,
  updater: (task: CronTask) => void,
): CronTask | null {
  return editCronFile((draft) => editTask(draft, taskId, updater));
}

export function recordTaskQueued(
  taskId: string,
  trigger: "automatic" | "manual",
  queuedAt: Date,
): CronTask | null {
  return updateTask(taskId, (task) => {
    projectTaskQueued(task, trigger, queuedAt);
  });
}

export function pauseTask(taskId: string): CronStateChangeResult {
  return editCronFile((draft) => pauseSchedule(draft, taskId));
}

export function resumeTask(
  taskId: string,
  scheduledFor?: Date,
  now = new Date(),
): CronStateChangeResult {
  return editCronFile((draft) =>
    resumeSchedule(draft, taskId, scheduledFor, now),
  );
}

export function garbageCollect(): number {
  return editCronFile((draft) => collectTasks(draft));
}

export function getActiveTasks(): CronTask[] {
  const data = readCronFile();
  return data.tasks.filter((t) => t.status === "active");
}

export function getCronFileMtime(): number {
  const path = getCronFilePath();
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
