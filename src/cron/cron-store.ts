import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isLocalAgentId } from "@/agent/agent-id";
import { replaceFile, syncDirectory } from "@/utils/durable-lock-async";
import { leaseRules } from "./cron-lease";
import { withCronLock } from "./cron-lock";
import {
  type AddTaskInput,
  type AddTaskResult,
  type CronDraft,
  type CronFileData,
  type CronSchedulerScope,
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
  removeAgentTasks,
  removeTask,
  resumeSchedule,
  type SchedulerOwner,
} from "./cron-task-data";
import { cronOwnerAlive, currentCronIdentity } from "./process-identity";

export async function readCronFile(
  path = getCronFilePath(),
): Promise<CronFileData> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
    throw error;
  }
  const data = JSON.parse(raw) as CronFileData;
  if (
    data?.version !== 1 ||
    !Array.isArray(data.tasks) ||
    data.tasks.some((task) => !task || typeof task.id !== "string")
  ) {
    throw new Error("Invalid version 1 cron file");
  }
  return { ...data, ...normalizeCronFileData(data) };
}

type PublishCronStore = (
  onDirectorySyncError?: (error: unknown) => void,
) => Promise<void>;

export async function editCronStore<T>(
  edit: (draft: CronDraft, publish: PublishCronStore) => T | Promise<T>,
): Promise<T> {
  const path = getCronFilePath();
  return withCronLock(dirname(path), async (lock) => {
    const draft = { data: await readCronFile(path), changed: false };
    const publish: PublishCronStore = async (onDirectorySyncError) => {
      if (!draft.changed) return;
      await replaceFile(path, JSON.stringify(draft.data, null, 2), 0o600, lock);
      await syncDirectory(dirname(path)).catch(onDirectorySyncError);
      draft.changed = false;
    };
    const result = await edit(draft, publish);
    await publish();
    return result;
  });
}

async function leases(data: CronFileData) {
  const owners = [
    data.scheduler_owner,
    ...Object.values(data.scheduler_owners),
  ];
  const live = new Set(
    await Promise.all(
      owners.map(async (owner) =>
        owner && (await cronOwnerAlive(owner)) ? owner : null,
      ),
    ),
  );
  return leaseRules(
    (owner): owner is SchedulerOwner => !!owner && live.has(owner),
  );
}

export async function hasLiveSchedulerOwner(
  data: CronFileData,
  scope: "local" | "cloud",
) {
  return (await leases(data)).hasLiveSchedulerOwner(data, scope);
}

async function schedulerOwner(token: string): Promise<SchedulerOwner> {
  return {
    pid: process.pid,
    token,
    started_at: new Date().toISOString(),
    ...(await currentCronIdentity()),
  };
}

export async function claimSchedulerLease(scope: CronSchedulerScope) {
  const owner = await schedulerOwner(randomUUID());
  return editCronStore(async (draft) => {
    (await leases(draft.data)).claim(draft, scope, owner);
    return {
      token: owner.token,
      tombstoneToken: draft.data.scheduler_owner?.token,
    };
  });
}

export async function refreshSchedulerLease(
  token: string,
  scope: CronSchedulerScope,
  tombstone?: string,
): Promise<boolean> {
  const data = await readCronFile();
  const check = (await leases(data)).refresh(
    { data, changed: false },
    token,
    scope,
    tombstone,
  );
  if (check !== "restore") return check;
  const owner = await schedulerOwner(token);
  return editCronStore(
    async (draft) =>
      (await leases(draft.data)).refresh(
        draft,
        token,
        scope,
        tombstone,
        () => owner,
      ) === true,
  );
}

export async function releaseSchedulerLease(
  token: string,
  scope: CronSchedulerScope,
) {
  await editCronStore(async (draft) =>
    (await leases(draft.data)).release(draft, token, scope),
  );
}

export async function addTask(input: AddTaskInput): Promise<AddTaskResult> {
  return editCronStore(async (draft) => {
    const task = insertTask(draft, input);
    const live = (await leases(draft.data)).hasLiveSchedulerOwner(
      draft.data,
      isLocalAgentId(input.agent_id) ? "local" : "cloud",
    );
    return { task, warning: live ? undefined : NO_SCHEDULER_WARNING };
  });
}

export async function listTasks(filters?: Parameters<typeof filterTasks>[1]) {
  return filterTasks(await readCronFile(), filters);
}
export async function getTask(id: string) {
  return (await readCronFile()).tasks.find((task) => task.id === id) ?? null;
}
export function deleteTask(id: string) {
  return editCronStore((draft) => removeTask(draft, id));
}
export function deleteAllTasks(agentId: string) {
  return editCronStore((draft) => removeAgentTasks(draft, agentId));
}
export function updateTask(
  id: string,
  edit: (task: CronTask) => void,
  matches?: (task: CronTask) => boolean,
) {
  return editCronStore((draft) => editTask(draft, id, edit, matches));
}
export function pauseTask(id: string) {
  return editCronStore((draft) => pauseSchedule(draft, id));
}
export function resumeTask(id: string, scheduledFor?: Date) {
  return editCronStore((draft) => resumeSchedule(draft, id, scheduledFor));
}
export function garbageCollect() {
  return editCronStore(collectTasks);
}
