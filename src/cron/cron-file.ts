import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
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

function writeCronFile(data: CronFileData): void {
  const path = getCronFilePath();
  const dir = getLettaDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { flush: true });
  renameSync(tmp, path);
}

function readLockOwner(lockDir: string): CronLockOwner | null {
  try {
    const raw = readFileSync(join(lockDir, OWNER_FILE), "utf-8");
    return JSON.parse(raw) as CronLockOwner;
  } catch {
    return null;
  }
}

function writeLockOwner(lockDir: string, owner: CronLockOwner): void {
  writeFileSync(join(lockDir, OWNER_FILE), JSON.stringify(owner));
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
    if (process.platform !== "win32") {
      const fd = openSync(dirname(lock), "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    rmSync(join(retired, OWNER_FILE), { force: true });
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

export function acquireLock(): LockHandle {
  const lockDir = getLockDirPath();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const token = randomBytes(4).toString("hex");

  while (Date.now() < deadline) {
    try {
      mkdirSync(lockDir, { recursive: false });
      const owner: CronLockOwner = {
        pid: process.pid,
        token,
        acquired_at: Date.now(),
        ...captureProcessIdentity(process.pid),
      };
      writeLockOwner(lockDir, owner);
      return {
        release() {
          try {
            const current = readLockOwner(lockDir);
            if (current && current.token === token) {
              rmSync(lockDir, { recursive: true, force: true });
            }
          } catch {}
        },
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        try {
          if (reapStaleLock(lockDir)) continue;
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
        if (sleepMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
        }
        continue;
      }
      throw err;
    }
  }

  throw new Error("Failed to acquire crons.lock — timed out after 5s");
}

export function withLock<T>(fn: () => T): T {
  const lock = acquireLock();
  try {
    return fn();
  } finally {
    lock.release();
  }
}

function editCronFile<T>(edit: (draft: CronDraft) => T): T {
  return withLock(() => {
    const draft = { data: readCronFile(), changed: false };
    const result = edit(draft);
    if (draft.changed) writeCronFile(draft.data);
    return result;
  });
}

export function addTask(input: AddTaskInput): AddTaskResult {
  return withLock(() => {
    const data = readCronFile();
    const task = insertTask({ data, changed: false }, input);
    writeCronFile(data);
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
