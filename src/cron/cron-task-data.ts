import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { resolveGlobalStateDir } from "@/utils/settings-path";
import { estimatePeriodMs, isValidCron } from "./parse-interval";

export type CronTaskStatus =
  | "active"
  | "paused"
  | "fired"
  | "missed"
  | "cancelled";
export type CancelReason = "conversation_not_found" | "expired";
export type CronRunOutcome =
  | "queued"
  | "delivered"
  | "missed"
  | "failed"
  | "skipped";
export type CronRunReason =
  | "scheduled_time_matched"
  | "one_off_due"
  | "dequeued"
  | "scheduler_inactive"
  | "started_too_late"
  | "queue_full"
  | "runtime_unavailable"
  | "task_cancelled"
  | "invalid_cron"
  | "scheduler_error";

export interface SchedulerOwner {
  pid: number;
  token: string;
  started_at: string;
  started?: string;
  process_start_ticks?: string | null;
  boot_id?: string | null;
}

export type CronSchedulerScope = "all" | "cloud" | "local";

export interface CronTask {
  id: string;
  agent_id: string;
  conversation_id: string;

  name: string;
  description: string;

  cron: string;
  timezone: string;
  recurring: boolean;

  prompt: string;

  status: CronTaskStatus;
  created_at: string;
  expires_at: string | null;
  last_fired_at: string | null;
  last_occurrence_id?: string;
  last_manual_occurrence_id?: string;
  fire_count: number;
  cancel_reason: CancelReason | null;
  jitter_offset_ms: number;

  last_run_at: string | null;
  last_run_outcome: CronRunOutcome | null;
  last_run_reason: CronRunReason | null;
  last_run_error: string | null;
  last_missed_at: string | null;
  missed_count: number;
  failed_count: number;

  scheduled_for: string | null;
  fired_at: string | null;
  missed_at: string | null;
}

export interface CronFileData {
  version: 1;
  scheduler_owner: SchedulerOwner | null;
  scheduler_owners: Partial<
    Record<Exclude<CronSchedulerScope, "all">, SchedulerOwner>
  >;
  tasks: CronTask[];
}

export interface AddTaskInput {
  agent_id: string;
  conversation_id?: string;
  name: string;
  description: string;
  cron: string;
  timezone?: string;
  recurring: boolean;
  prompt: string;
  scheduled_for?: Date;
}

export interface AddTaskResult {
  task: CronTask;
  warning?: string;
}

export interface CronStateChangeResult {
  success: boolean;
  found: boolean;
  task?: CronTask;
  error?: string;
}

export function getCronFilePath(): string {
  return join(resolveGlobalStateDir(), "crons.json");
}

export function emptyFile(): CronFileData {
  return {
    version: 1,
    scheduler_owner: null,
    scheduler_owners: {},
    tasks: [],
  };
}

function normalizeTask(task: CronTask): CronTask {
  return {
    ...task,
    ...(task.last_occurrence_id?.startsWith(`${task.id}@manual:`)
      ? {
          last_manual_occurrence_id:
            task.last_manual_occurrence_id ?? task.last_occurrence_id,
          last_occurrence_id: undefined,
        }
      : {}),
    last_run_at: task.last_run_at ?? null,
    last_run_outcome: task.last_run_outcome ?? null,
    last_run_reason: task.last_run_reason ?? null,
    last_run_error: task.last_run_error ?? null,
    last_missed_at: task.last_missed_at ?? null,
    missed_count: task.missed_count ?? 0,
    failed_count: task.failed_count ?? 0,
  };
}

export function normalizeCronFileData(data: CronFileData): CronFileData {
  return {
    version: 1,
    scheduler_owner: data.scheduler_owner ?? null,
    scheduler_owners:
      data.scheduler_owners && typeof data.scheduler_owners === "object"
        ? data.scheduler_owners
        : {},
    tasks: Array.isArray(data.tasks) ? data.tasks.map(normalizeTask) : [],
  };
}

export interface CronDraft {
  data: CronFileData;
  changed: boolean;
}
export const NO_SCHEDULER_WARNING =
  "No letta server is currently running. This task will only execute when a WS listener is active.";
const MAX_ACTIVE_TASKS_PER_AGENT = 50;
const TASK_ID_BYTES = 4;
const GC_AGE_MS = 24 * 60 * 60 * 1000;

function generateTaskId(): string {
  return randomBytes(TASK_ID_BYTES).toString("hex");
}

function assertValidCronForPersistence(cron: string): void {
  if (!isValidCron(cron)) {
    throw new Error(
      `Invalid cron expression "${cron}". Schedule was not saved.`,
    );
  }
}

function simpleHash(s: string): number {
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    const char = s.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return Math.abs(hash);
}

export function computeJitter(
  taskId: string,
  cron: string,
  recurring: boolean,
  scheduledFor: Date | null,
  createdAt: Date,
): number {
  if (recurring) {
    const periodMs = estimatePeriodMs(cron);
    if (periodMs <= 0) return 0;
    const maxJitter = Math.min(periodMs * 0.1, 59_999);
    return simpleHash(taskId) % Math.max(1, Math.floor(maxJitter));
  }

  if (!scheduledFor) return 0;

  const min = scheduledFor.getMinutes();
  if (min === 0 || min === 30) {
    const offset = -(simpleHash(taskId) % 90_000);
    if (scheduledFor.getTime() + offset < createdAt.getTime()) return 0;
    return offset;
  }

  return 0;
}

export function insertTask(draft: CronDraft, input: AddTaskInput): CronTask {
  const { data } = draft;
  const agentId = input.agent_id;
  const conversationId = input.conversation_id ?? "new";

  const scheduledCount = data.tasks.filter(
    (task) =>
      task.agent_id === agentId && !TERMINAL_TASK_STATUSES.has(task.status),
  ).length;
  if (scheduledCount >= MAX_ACTIVE_TASKS_PER_AGENT) {
    throw new Error(
      `Agent ${agentId} has ${scheduledCount} active or paused tasks (max ${MAX_ACTIVE_TASKS_PER_AGENT}). Delete some before adding more.`,
    );
  }

  assertValidCronForPersistence(input.cron);

  const now = new Date();
  const taskId = generateTaskId();
  const timezone =
    input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  const task: CronTask = {
    id: taskId,
    agent_id: agentId,
    conversation_id: conversationId,
    name: input.name,
    description: input.description,
    cron: input.cron,
    timezone,
    recurring: input.recurring,
    prompt: input.prompt,
    status: "active",
    created_at: now.toISOString(),
    expires_at: null,
    last_fired_at: null,
    fire_count: 0,
    cancel_reason: null,
    jitter_offset_ms: computeJitter(
      taskId,
      input.cron,
      input.recurring,
      input.scheduled_for ?? null,
      now,
    ),
    last_run_at: null,
    last_run_outcome: null,
    last_run_reason: null,
    last_run_error: null,
    last_missed_at: null,
    missed_count: 0,
    failed_count: 0,
    scheduled_for: input.scheduled_for?.toISOString() ?? null,
    fired_at: null,
    missed_at: null,
  };

  data.tasks.push(task);
  draft.changed = true;
  return task;
}
export function removeTask(draft: CronDraft, taskId: string): boolean {
  const { data } = draft;
  const idx = data.tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) return false;
  data.tasks.splice(idx, 1);
  draft.changed = true;
  return true;
}
export function removeAgentTasks(draft: CronDraft, agentId: string): number {
  const { data } = draft;
  const before = data.tasks.length;
  data.tasks = data.tasks.filter((t) => t.agent_id !== agentId);
  const removed = before - data.tasks.length;
  if (removed > 0) draft.changed = true;
  return removed;
}
export function editTask(
  draft: CronDraft,
  taskId: string,
  updater: (task: CronTask) => void,
  matches?: (task: CronTask) => boolean,
): CronTask | null {
  const { data } = draft;
  const task = data.tasks.find((t) => t.id === taskId);
  if (!task || (matches && !matches(task))) return null;
  const originalCron = task.cron;
  updater(task);
  const cronChanged = task.cron !== originalCron;
  if (cronChanged) assertValidCronForPersistence(task.cron);
  if (cronChanged && task.last_run_reason === "invalid_cron") {
    task.last_run_at = null;
    task.last_run_outcome = null;
    task.last_run_reason = null;
    task.last_run_error = null;
  }
  draft.changed = true;
  return { ...task };
}
export function pauseSchedule(
  draft: CronDraft,
  taskId: string,
): CronStateChangeResult {
  const { data } = draft;
  const task = data.tasks.find((candidate) => candidate.id === taskId);
  if (!task) {
    return { success: false, found: false, error: "Schedule not found" };
  }
  if (task.status === "paused") {
    return { success: true, found: true, task: { ...task } };
  }
  if (task.status !== "active") {
    return {
      success: false,
      found: true,
      task: { ...task },
      error: "Completed schedules cannot be paused",
    };
  }

  task.status = "paused";
  draft.changed = true;
  return { success: true, found: true, task: { ...task } };
}
export function resumeSchedule(
  draft: CronDraft,
  taskId: string,
  scheduledFor?: Date,
  now = new Date(),
): CronStateChangeResult {
  const { data } = draft;
  const task = data.tasks.find((candidate) => candidate.id === taskId);
  if (!task) {
    return { success: false, found: false, error: "Schedule not found" };
  }
  if (task.status === "active") {
    return { success: true, found: true, task: { ...task } };
  }
  if (task.status !== "paused") {
    return {
      success: false,
      found: true,
      task: { ...task },
      error: "Completed schedules cannot be resumed",
    };
  }

  if (!task.recurring) {
    const resumeAt =
      scheduledFor ??
      (task.scheduled_for ? new Date(task.scheduled_for) : null);
    if (!resumeAt || Number.isNaN(resumeAt.getTime())) {
      return {
        success: false,
        found: true,
        task: { ...task },
        error: "A one-off schedule requires a valid scheduled_for timestamp",
      };
    }
    if (resumeAt.getTime() <= now.getTime()) {
      return {
        success: false,
        found: true,
        task: { ...task },
        error:
          "An overdue one-off schedule requires a new future scheduled_for timestamp",
      };
    }
    if (scheduledFor) {
      task.scheduled_for = scheduledFor.toISOString();
      task.jitter_offset_ms = computeJitter(
        task.id,
        task.cron,
        false,
        scheduledFor,
        new Date(task.created_at),
      );
    }
  }

  task.status = "active";
  draft.changed = true;
  return { success: true, found: true, task: { ...task } };
}
export function collectTasks(draft: CronDraft): number {
  const { data } = draft;
  const cutoff = Date.now() - GC_AGE_MS;
  const before = data.tasks.length;

  data.tasks = data.tasks.filter((t) => {
    if (!TERMINAL_TASK_STATUSES.has(t.status)) return true;
    const createdAt = new Date(t.created_at).getTime();
    const terminalAt = Math.max(
      t.last_fired_at ? new Date(t.last_fired_at).getTime() : 0,
      t.fired_at ? new Date(t.fired_at).getTime() : 0,
      t.missed_at ? new Date(t.missed_at).getTime() : 0,
      createdAt,
    );
    return terminalAt > cutoff;
  });

  const removed = before - data.tasks.length;
  if (removed > 0) draft.changed = true;
  return removed;
}
const TERMINAL_TASK_STATUSES = new Set<CronTaskStatus>([
  "fired",
  "missed",
  "cancelled",
]);

export function projectTaskQueued(
  task: CronTask,
  trigger: "automatic" | "manual",
  queuedAt: Date,
): void {
  const queuedAtIso = queuedAt.toISOString();
  if (trigger === "automatic" && !task.recurring) {
    task.status = "fired";
    task.fired_at = queuedAtIso;
  }
  task.last_fired_at = queuedAtIso;
  task.fire_count += 1;
  task.last_run_at = queuedAtIso;
  task.last_run_outcome = "queued";
  task.last_run_reason = task.recurring
    ? "scheduled_time_matched"
    : "one_off_due";
  task.last_run_error = null;
}
export function filterTasks(
  data: CronFileData,
  filters?: {
    agent_id?: string;
    conversation_id?: string;
  },
): CronTask[] {
  let tasks = data.tasks;
  if (filters?.agent_id) {
    tasks = tasks.filter((t) => t.agent_id === filters.agent_id);
  }
  if (filters?.conversation_id) {
    tasks = tasks.filter((t) => t.conversation_id === filters.conversation_id);
  }
  return tasks;
}
