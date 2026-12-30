import { isLocalAgentId } from "@/agent/agent-id";
import { getBackend } from "@/backend";
import type { ConversationCreateBody } from "@/backend/backend";
import type { DequeuedBatch, QueueRuntime } from "@/queue/queue-runtime";
import { debugWarn } from "@/utils/debug";
import { TO_SUBSCRIBERS } from "@/websocket/listener/connection";
import { ensureConversationQueueRuntime } from "@/websocket/listener/conversation-runtime";
import { emitProtocolV2Message } from "@/websocket/listener/protocol-outbound";
import { scheduleQueuePump } from "@/websocket/listener/queue";
import {
  getActiveRuntime,
  getConversationRuntimeKey,
  getOrCreateConversationRuntime,
  isSidebandOnlyScope,
} from "@/websocket/listener/runtime";
import type { ListenerTransport } from "@/websocket/listener/transport";
import type {
  CronTurnStart,
  IncomingMessage,
  StartListenerOptions,
} from "@/websocket/listener/types";
import {
  type CronOccurrence,
  createCronFire,
  cronOccurrenceId,
} from "./cron-fire";
import { ownerMatches } from "./cron-lease";
import {
  claimSchedulerLease,
  garbageCollect,
  getTask,
  readCronFile,
  refreshSchedulerLease,
  releaseSchedulerLease,
  updateTask,
} from "./cron-store";
import type { CronSchedulerScope, CronTask } from "./cron-task-data";
import { cronMatchesTime, isValidCron } from "./parse-interval";
import {
  type CronPromptTiming,
  formatCronPrompt,
  getIntendedCronOccurrence,
} from "./prompt";
import {
  appendCronRunLog,
  getCronRunLogPath,
  safeAppendCronRunLogForTask,
} from "./run-log";
import { getLocalCronExecutionError } from "./runner";
import { SCHEDULE_ORIGIN_TAG } from "./scheduled-task-prompt";

export {
  type CronPromptTiming,
  formatCronPrompt,
  formatTimezoneQualifiedIso,
  getIntendedCronOccurrence,
} from "./prompt";

type ProcessQueuedTurn = (
  queuedTurn: IncomingMessage,
  dequeuedBatch: DequeuedBatch,
) => Promise<void>;

export const CRON_SCHEDULER_SCOPE_ENV = "LETTA_CRON_SCHEDULER_SCOPE";

export function resolveCronSchedulerScope(
  value = process.env[CRON_SCHEDULER_SCOPE_ENV],
): CronSchedulerScope {
  return value === "cloud" || value === "local" ? value : "all";
}

export function taskMatchesCronSchedulerScope(
  task: CronTask,
  scope: CronSchedulerScope,
): boolean {
  if (scope === "all") return true;
  return scope === "local"
    ? isLocalAgentId(task.agent_id)
    : !isLocalAgentId(task.agent_id);
}

const TICK_INTERVAL_MS = 60_000;
const GC_INTERVAL_MS = 60 * 60_000;
const TOMBSTONE_HEARTBEAT_MS = 1_000;
const LEASE_RETRY_MS = 30_000;
const MAX_LEASE_RETRIES = 3;
const SLOW_LEASE_RETRY_MS = 5 * 60_000;

const NEW_CONVERSATION_TARGET = "new";

function logScheduler(opts: StartListenerOptions, message: string): void {
  if (opts.onLog) {
    opts.onLog(`[Cron] ${message}`);
    return;
  }
  debugWarn("Cron", message);
}

export function minuteKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function wrapCronPrompt(
  task: CronTask,
  timing: CronPromptTiming,
): string {
  return formatCronPrompt(task, timing);
}

async function resolveCronFireConversationId(
  task: CronTask,
): Promise<string | undefined> {
  if (task.conversation_id === NEW_CONVERSATION_TARGET) {
    const backend = getBackend();
    const conversation = await backend.createConversation({
      ...(!backend.capabilities.localModelCatalog && { model: "inherit" }),
      agent_id: task.agent_id,
      summary: task.name,
      tags: [SCHEDULE_ORIGIN_TAG],
    } as ConversationCreateBody);
    return conversation.id;
  }

  return task.conversation_id === "default" ? undefined : task.conversation_id;
}

function emitCronsUpdated(
  socket: ListenerTransport,
  task: CronTask,
  conversationId?: string | null,
): void {
  const listener = getActiveRuntime();
  if (!listener) return;
  const runtimeScope = {
    agent_id: task.agent_id,
    conversation_id: conversationId ?? task.conversation_id ?? "default",
  };
  const payload = {
    type: "crons_updated" as const,
    timestamp: Date.now(),
    agent_id: task.agent_id,
    conversation_id: runtimeScope.conversation_id,
  };
  emitProtocolV2Message(
    socket,
    listener,
    payload,
    runtimeScope,
    TO_SUBSCRIBERS,
  );
}

export function shouldFireTask(task: CronTask, now: Date): boolean {
  if (!task.recurring && task.scheduled_for) {
    const scheduledMs =
      new Date(task.scheduled_for).getTime() + task.jitter_offset_ms;
    return scheduledMs <= now.getTime();
  }

  return cronMatchesTime(task.cron, now, task.timezone);
}

function getInvalidCronError(cron: string): string {
  return `Invalid cron expression "${cron}". Delete and recreate this schedule.`;
}

function hasReportedInvalidCron(task: CronTask): boolean {
  return (
    task.last_run_outcome === "failed" &&
    task.last_run_reason === "invalid_cron" &&
    task.last_run_error === getInvalidCronError(task.cron)
  );
}

export async function handleInvalidRecurringTask(
  task: CronTask,
  now: Date,
): Promise<boolean> {
  if (!task.recurring || isValidCron(task.cron)) return false;

  const error = getInvalidCronError(task.cron);
  if (hasReportedInvalidCron(task)) return true;

  const updated = await updateTask(
    task.id,
    (current) => {
      current.last_run_at = now.toISOString();
      current.last_run_outcome = "failed";
      current.last_run_reason = "invalid_cron";
      current.last_run_error = error;
      current.failed_count++;
    },
    (current) =>
      current.status === "active" &&
      current.recurring &&
      current.cron === task.cron &&
      !hasReportedInvalidCron(current),
  );
  if (!updated) return false;
  await safeAppendCronRunLogForTask(task, {
    status: "error",
    outcome: "failed",
    reason: "invalid_cron",
    error,
    runAtMs: now.getTime(),
  });
  return true;
}

export async function handleMissedOneShot(
  task: CronTask,
  now: Date,
): Promise<boolean> {
  if (task.recurring || !task.scheduled_for) return false;
  if (
    task.status !== "active" ||
    now.getTime() <= Date.parse(task.scheduled_for) + 5 * 60_000
  )
    return false;
  const updated = await updateTask(
    task.id,
    (t) => {
      const failed = t.last_run_outcome === "failed";
      t.last_run_reason = failed
        ? (t.last_run_reason ?? "scheduler_error")
        : "scheduler_inactive";
      if (!failed) t.last_run_error = null;
      t.status = "missed";
      t.missed_at = now.toISOString();
      t.last_run_at = t.missed_at;
      t.last_run_outcome = "missed";
      t.last_missed_at = t.scheduled_for;
      t.missed_count++;
    },
    (t) =>
      !t.recurring &&
      t.status === "active" &&
      t.scheduled_for === task.scheduled_for,
  );
  if (!updated) return false;
  await safeAppendCronRunLogForTask(updated, {
    status: "skipped",
    outcome: "missed",
    reason: updated.last_run_reason ?? "scheduler_inactive",
    summary: "missed",
    error: updated.last_run_error ?? undefined,
    runAtMs: now.getTime(),
    scheduledFor: updated.scheduled_for,
    missedCount: 1,
  });
  return true;
}

export async function handleTaskPreflight(
  task: CronTask,
  now: Date,
): Promise<boolean> {
  return (
    (await handleInvalidRecurringTask(task, now)) ||
    handleMissedOneShot(task, now)
  );
}

type Lease = Awaited<ReturnType<typeof claimSchedulerLease>>;

function createContext(
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: ProcessQueuedTurn,
) {
  const scope = resolveCronSchedulerScope();
  const state = {
    lease: null as Lease | null,
    timers: new Set<ReturnType<typeof setTimeout>>(),
    jitter: new Set<ReturnType<typeof setTimeout>>(),
    minute: "",
    fired: new Set<string>(),
    ticking: false,
    claiming: false,
    heartbeat: undefined as Promise<boolean> | undefined,
  };
  const listener = getActiveRuntime();
  const queueItems = new Map<string, { queue: QueueRuntime; id: string }>();
  const fire: ReturnType<typeof createCronFire<CronTurnStart>> =
    createCronFire<CronTurnStart>({
      log: opts.cronOccurrenceLog,
      canStart: ({ runtime, lease }) =>
        runtime.turnLifecycle.isCurrent(lease) && !lease.signal.aborted,
      accepts: (row): boolean =>
        context?.state === state &&
        (row.trigger === "manual" ||
          scope === "all" ||
          (scope === "local") === isLocalAgentId(row.agentId)),
      holdsLease: (data) =>
        !!state.lease &&
        ownerMatches(
          scope === "all" ? data.scheduler_owner : data.scheduler_owners[scope],
          state.lease.token,
        ),
      enqueue(row, task) {
        const active = getActiveRuntime();
        let error: string | undefined;
        if (!active || active !== listener || active.intentionallyClosed)
          error = "No active runtime";
        else if (
          isSidebandOnlyScope(
            active,
            getConversationRuntimeKey(row.agentId, row.conversationId),
          )
        ) {
          error = "Conversation is only held for remote worker control";
        } else {
          const runtime = ensureConversationQueueRuntime(
            active,
            getOrCreateConversationRuntime(
              active,
              row.agentId,
              row.conversationId,
            ),
          );
          const item = runtime.queueRuntime.enqueue(
            {
              kind: "cron_prompt",
              source: "cron",
              text: row.text,
              cronTaskId: task.id,
              cronOccurrenceId: row.id,
              agentId: row.agentId,
              conversationId: row.conversationId,
            },
            { preserveExisting: true },
          );
          if (item) {
            queueItems.set(row.id, {
              queue: runtime.queueRuntime,
              id: item.id,
            });
            return true;
          }
          error = "queue buffer limit";
        }
        task.last_run_at = row.at;
        task.last_run_outcome = "failed";
        task.last_run_reason =
          error === "queue buffer limit" ? "queue_full" : "runtime_unavailable";
        task.last_run_error = error;
        task.failed_count += 1;
        void safeAppendCronRunLogForTask(task, {
          status: "error",
          outcome: "failed",
          reason: task.last_run_reason,
          error,
          runAtMs: Date.parse(row.at),
          scheduledFor: task.scheduled_for,
        });
        return false;
      },
      withdraw(row) {
        const item = queueItems.get(row.id);
        item?.queue.withdrawItem(item.id);
        queueItems.delete(row.id);
      },
      projected(row, task) {
        const id = queueItems.get(row.id)?.id;
        queueItems.delete(row.id);
        if (
          !listener ||
          listener !== getActiveRuntime() ||
          listener.intentionallyClosed
        )
          return;
        void safeAppendCronRunLogForTask(task, {
          status: "ok",
          outcome: "queued",
          reason: task.recurring ? "scheduled_time_matched" : "one_off_due",
          queueItemId: id,
          runAtMs: Date.parse(row.at),
          scheduledFor: task.scheduled_for,
          firedAt: row.at,
          conversationId: row.conversationId,
        });
        const runtime = getOrCreateConversationRuntime(
          listener,
          row.agentId,
          row.conversationId,
        );
        scheduleQueuePump(runtime, socket, opts, processQueuedTurn);
        emitCronsUpdated(socket, task, row.conversationId);
      },
      async skipped(row) {
        await appendCronRunLog(getCronRunLogPath(row.taskId), {
          ts: Date.now(),
          jobId: row.taskId,
          action: "finished",
          status: "skipped",
          outcome: "skipped",
          reason: "task_cancelled",
          agentId: row.agentId,
          conversationId: row.conversationId,
        });
      },
    });
  if (listener && opts.cronOccurrenceLog) {
    listener.cronOccurrences = fire;
    listener.waitForCronProjection = fire.projected;
  }
  return { state, scope, fire, socket, opts };
}

type Scheduler = ReturnType<typeof createContext>;
let context: Scheduler | null = null;

async function prepare(
  task: CronTask,
  intendedOccurrence: Date,
  trigger: CronOccurrence["trigger"],
): Promise<CronOccurrence | null> {
  const schedulerNow = new Date();
  try {
    const conversationId =
      (await resolveCronFireConversationId(task)) ?? "default";
    return {
      id: cronOccurrenceId(task.id, intendedOccurrence, trigger),
      taskId: task.id,
      agentId: task.agent_id,
      conversationId,
      text: wrapCronPrompt(task, { intendedOccurrence, schedulerNow }),
      at: schedulerNow.toISOString(),
      trigger,
    };
  } catch (error) {
    await safeAppendCronRunLogForTask(task, {
      status: "error",
      error: String(error),
      runAtMs: schedulerNow.getTime(),
      scheduledFor: task.scheduled_for,
    });
    return null;
  }
}

export async function runCronTaskNow(taskId: string) {
  const executionError = getLocalCronExecutionError();
  if (executionError)
    return { success: false, found: false, error: executionError };
  const task = await getTask(taskId);
  if (!task)
    return { success: false, found: false, error: "Schedule not found" };
  if (task.status !== "active" && task.status !== "paused")
    return {
      success: false,
      found: true,
      task,
      error: "Completed schedules cannot run again",
    };
  const ctx = context;
  if (!ctx)
    return {
      success: false,
      found: true,
      task,
      error: "Cron scheduler is not running",
    };
  const row = await prepare(
    task,
    getIntendedCronOccurrence(task, new Date()),
    "manual",
  );
  if (!row || !(await ctx.fire.submit([row])).has(row.id))
    return {
      success: false,
      found: true,
      task,
      error: "Failed to enqueue schedule run",
    };
  return { success: true, found: true, task: (await getTask(taskId)) ?? task };
}

function holdLease(ctx: Scheduler): Promise<boolean> {
  const { state, scope, opts } = ctx;
  state.heartbeat ??= (async () => {
    const lease = state.lease;
    if (!lease || context !== ctx) return false;
    if (await refreshSchedulerLease(lease.token, scope, lease.tombstoneToken))
      return context === ctx;
    if (context !== ctx) return false;
    if (scope === "all") {
      logScheduler(opts, "Scheduler lease lost. Stopping.");
      await stopScheduler();
      return false;
    }
    try {
      const reclaimed = await claimSchedulerLease(scope);
      if (context !== ctx) {
        await releaseSchedulerLease(reclaimed.token, scope);
        return false;
      }
      state.lease = reclaimed;
      logScheduler(opts, "Reclaimed scoped scheduler lease.");
      return true;
    } catch (error) {
      logScheduler(opts, `Scheduler lease lost; retrying: ${error}`);
      for (const timer of state.jitter) clearTimeout(timer);
      state.jitter.clear();
      return false;
    }
  })().finally(() => {
    state.heartbeat = undefined;
  });
  return state.heartbeat;
}

async function tick(ctx: Scheduler): Promise<void> {
  const { state, scope } = ctx;
  if (state.ticking) return;
  state.ticking = true;
  try {
    if (!(await holdLease(ctx))) return;
    const claimed = await ctx.fire.recover();
    const { tasks } = await readCronFile();
    const matched = new Date();
    const minute = minuteKey(matched);
    if (state.minute !== minute) {
      state.fired.clear();
      state.minute = minute;
    }
    const due: Promise<CronOccurrence | null>[] = [];
    for (const task of tasks) {
      if (context !== ctx) return;
      if (
        task.status !== "active" ||
        !taskMatchesCronSchedulerScope(task, scope)
      )
        continue;
      const intended = getIntendedCronOccurrence(task, matched);
      if (
        !task.recurring &&
        claimed.has(cronOccurrenceId(task.id, intended, "automatic"))
      )
        continue;
      if (await handleTaskPreflight(task, matched)) {
        if (task.recurring && !hasReportedInvalidCron(task))
          emitCronsUpdated(ctx.socket, task);
        continue;
      }
      if (state.fired.has(task.id) || !shouldFireTask(task, matched)) continue;
      state.fired.add(task.id);
      if (!task.recurring || task.jitter_offset_ms <= 0) {
        due.push(prepare(task, intended, "automatic"));
      } else {
        const timer = setTimeout(() => {
          state.jitter.delete(timer);
          void (async () => {
            if (context !== ctx || !(await holdLease(ctx))) return;
            const fresh = await getTask(task.id);
            if (!fresh || fresh.status !== "active") return;
            const row = await prepare(fresh, intended, "automatic");
            if (row) await ctx.fire.submit([row]);
          })().catch((error) =>
            logScheduler(ctx.opts, `Error firing task ${task.id}: ${error}`),
          );
        }, task.jitter_offset_ms);
        state.jitter.add(timer);
      }
    }
    await ctx.fire.submit(
      (await Promise.all(due)).filter((row) => row !== null),
    );
  } finally {
    state.ticking = false;
  }
}

async function tryStart(ctx: Scheduler, attempt: number): Promise<void> {
  const { state, scope, opts } = ctx;
  if (context !== ctx || state.claiming || state.lease) return;
  state.claiming = true;
  try {
    let lease: Lease;
    try {
      lease = await claimSchedulerLease(scope);
    } catch (error) {
      if (context !== ctx) return;
      const slow = attempt >= MAX_LEASE_RETRIES;
      if (attempt <= MAX_LEASE_RETRIES) {
        logScheduler(
          opts,
          `Could not claim scheduler lease (attempt ${attempt + 1}): ${error}`,
        );
        logScheduler(
          opts,
          slow
            ? "Another process may hold the lease. Retrying every 5 minutes."
            : "Cron tasks will not fire until the scheduler starts. Retrying...",
        );
      }
      const retry = () => tryStart(ctx, attempt + 1);
      if (slow && attempt === MAX_LEASE_RETRIES) {
        const timer = setInterval(retry, SLOW_LEASE_RETRY_MS);
        timer.unref();
        state.timers.add(timer);
      } else if (!slow) {
        const timer = setTimeout(retry, LEASE_RETRY_MS);
        timer.unref();
        state.timers.add(timer);
      }
      return;
    }
    if (context !== ctx) {
      await releaseSchedulerLease(lease.token, scope);
      return;
    }
    for (const timer of state.timers) clearInterval(timer);
    state.timers.clear();
    if (attempt > MAX_LEASE_RETRIES)
      logScheduler(opts, "Claimed scheduler lease on slow retry.");
    state.lease = lease;
    const periodic = (work: () => Promise<unknown>, ms: number) => {
      state.timers.add(
        setInterval(() => {
          void work().catch((error) =>
            logScheduler(opts, `Scheduler error: ${error}`),
          );
        }, ms),
      );
    };
    periodic(() => tick(ctx), TICK_INTERVAL_MS);
    periodic(garbageCollect, GC_INTERVAL_MS);
    if (scope !== "all") periodic(() => holdLease(ctx), TOMBSTONE_HEARTBEAT_MS);
    await tick(ctx);
  } catch (error) {
    logScheduler(opts, `Scheduler error: ${error}`);
  } finally {
    state.claiming = false;
  }
}

export async function startScheduler(
  socket: ListenerTransport,
  opts: StartListenerOptions,
  processQueuedTurn: ProcessQueuedTurn,
  retryCount = 0,
): Promise<void> {
  if (context || getLocalCronExecutionError()) return;
  context = createContext(socket, opts, processQueuedTurn);
  await tryStart(context, retryCount);
}

export async function stopScheduler(): Promise<void> {
  const ctx = context;
  context = null;
  if (!ctx) return;
  for (const timer of [...ctx.state.jitter, ...ctx.state.timers])
    clearTimeout(timer);
  if (ctx.state.lease) {
    try {
      await releaseSchedulerLease(ctx.state.lease.token, ctx.scope);
    } catch (error) {
      logScheduler(ctx.opts, `Error releasing scheduler lease: ${error}`);
    }
  }
}

export function isSchedulerRunning(): boolean {
  return !!context?.state.lease;
}
