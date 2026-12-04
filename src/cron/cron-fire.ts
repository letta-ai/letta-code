import { randomUUID } from "node:crypto";
import { editCronStore } from "./cron-store";
import type { CronFileData, CronTask } from "./cron-task-data";
import { projectTaskQueued } from "./cron-task-data";
import { cronMatchesTime } from "./parse-interval";

export interface CronOccurrence {
  id: string;
  taskId: string;
  agentId: string;
  conversationId: string;
  text: string;
  at: string;
  trigger: "automatic" | "manual";
  previousOccurrenceId?: string;
}

export interface CronOccurrenceLog<Turn> {
  claim(rows: readonly CronOccurrence[]): Promise<readonly string[]>;
  claimed(): Promise<readonly CronOccurrence[]>;
  started(ids: readonly string[], turn: Turn): Promise<void>;
  drop(ids: readonly string[], reason?: "interrupted"): Promise<void>;
}

export function cronOccurrenceId(
  taskId: string,
  intended: Date,
  trigger: CronOccurrence["trigger"],
): string {
  return `${taskId}@${trigger === "manual" ? `manual:${randomUUID()}` : intended.toISOString()}`;
}

export function matchesIntendedOccurrence(
  task: CronTask,
  intended: Date,
): boolean {
  if (!Number.isFinite(intended.getTime())) return false;
  return !task.recurring && task.scheduled_for
    ? Date.parse(task.scheduled_for) === intended.getTime()
    : cronMatchesTime(task.cron, intended, task.timezone);
}

function acceptsOccurrence(task: CronTask, row: CronOccurrence): boolean {
  if (task.status === "cancelled" || task.status === "missed") return false;
  if (row.trigger === "manual") return true;
  return (
    task.status !== "paused" &&
    row.id.startsWith(`${task.id}@`) &&
    matchesIntendedOccurrence(task, new Date(row.id.slice(task.id.length + 1)))
  );
}

function projectionField(row: CronOccurrence) {
  return row.trigger === "manual"
    ? "last_manual_occurrence_id"
    : "last_occurrence_id";
}

export function orderedCronClaims(
  rows: readonly CronOccurrence[],
): CronOccurrence[] {
  const remaining = new Map(rows.map((row) => [row.id, row]));
  const ordered: CronOccurrence[] = [];
  for (const row of rows) {
    const chain: CronOccurrence[] = [];
    let next: CronOccurrence | undefined = row;
    while (next && remaining.delete(next.id)) {
      chain.push(next);
      next = next.previousOccurrenceId
        ? remaining.get(next.previousOccurrenceId)
        : undefined;
    }
    ordered.push(...chain.reverse());
  }
  return ordered;
}

type FireRequest = {
  rows: readonly CronOccurrence[];
  replay: boolean;
  resolve: (queued: ReadonlySet<string>) => void;
  reject: (error: unknown) => void;
};

export function createCronFire<Turn>(options: {
  log?: CronOccurrenceLog<Turn>;
  enqueue: (row: CronOccurrence, task: CronTask) => boolean;
  withdraw?: (row: CronOccurrence) => void;
  projected: (row: CronOccurrence, task: CronTask) => void;
  skipped: (row: CronOccurrence) => Promise<void>;
  accepts: (row: CronOccurrence) => boolean;
  holdsLease?: (data: CronFileData) => boolean;
  canStart?: (turn: Turn) => boolean;
  transaction?: typeof editCronStore;
}) {
  const { log } = options;
  const pending: FireRequest[] = [];
  const queued = new Map<string, symbol>();
  const settled = new Set<string>();
  const interrupted = new Set<readonly string[]>();
  const blockedTasks = new Set<string>();
  let draining = false;
  const projection = new Map<string, Promise<void>>();

  async function drain() {
    const requests: FireRequest[] = [];
    const successful = new Set<string>();
    try {
      await (options.transaction ?? editCronStore)(async (draft, publish) => {
        do {
          const batch = pending.splice(0);
          requests.push(...batch);
          const tasks = new Map(
            draft.data.tasks.map((task) => [task.id, task]),
          );
          const claims = new Map<string, CronOccurrence>();
          const replay = new Map<string, CronOccurrence>();
          const previous = {
            automatic: new Map<string, string>(),
            manual: new Map<string, string>(),
          };
          for (const request of batch) {
            for (const row of request.rows) {
              const task = tasks.get(row.taskId);
              if (
                !options.accepts(row) ||
                (row.trigger === "automatic" &&
                  options.holdsLease?.(draft.data) === false)
              )
                continue;
              if (request.replay) {
                if (settled.has(row.id)) continue;
                if (!task || !acceptsOccurrence(task, row)) {
                  options.withdraw?.(row);
                  queued.delete(row.id);
                  projection.delete(row.id);
                  await options.skipped(row);
                  await log?.drop([row.id]);
                  blockedTasks.delete(row.taskId);
                } else {
                  replay.set(row.id, row);
                }
              } else if (
                task &&
                task.status !== "fired" &&
                acceptsOccurrence(task, row) &&
                !blockedTasks.has(task.id) &&
                task[projectionField(row)] !== row.id &&
                !claims.has(row.id)
              ) {
                claims.set(row.id, {
                  ...row,
                  previousOccurrenceId:
                    previous[row.trigger].get(task.id) ??
                    task[projectionField(row)],
                });
                previous[row.trigger].set(task.id, row.id);
              }
            }
          }
          const accepted = new Set(
            claims.size && log
              ? await log.claim([...claims.values()])
              : claims.keys(),
          );
          for (const id of accepted) {
            const row = claims.get(id);
            if (row) replay.set(id, row);
          }
          const deferred = new Set<string>();
          const projected: [CronOccurrence, CronTask][] = [];
          for (const row of replay.values()) {
            const field = projectionField(row);
            const task = tasks.get(row.taskId);
            if (!task || deferred.has(task.id) || !options.accepts(row))
              continue;
            if (!queued.has(row.id)) {
              if (!options.enqueue(row, task)) {
                if (log) {
                  blockedTasks.add(task.id);
                  deferred.add(task.id);
                }
                draft.changed = true;
                continue;
              }
              queued.set(row.id, Symbol());
            }
            blockedTasks.delete(task.id);
            const unfiredOneOff =
              row.trigger === "automatic" &&
              !task.recurring &&
              task.status === "active";
            if (
              task[field] !== row.id &&
              (accepted.has(row.id) ||
                unfiredOneOff ||
                task[field] === row.previousOccurrenceId)
            ) {
              projectTaskQueued(task, row.trigger, new Date(row.at));
              task[field] = row.id;
              draft.changed = true;
            }
            projected.push([row, task]);
          }
          let directorySyncError: unknown;
          try {
            const published = publish(
              log
                ? undefined
                : (error) => {
                    directorySyncError = error;
                  },
            );
            for (const [row] of projected) projection.set(row.id, published);
            await published;
          } catch (error) {
            for (const [row] of projected) {
              if (log) blockedTasks.add(row.taskId);
              else {
                options.withdraw?.(row);
                projection.delete(row.id);
                queued.delete(row.id);
              }
            }
            throw error;
          }
          for (const [row, task] of projected) {
            projection.delete(row.id);
            successful.add(row.id);
            options.projected(row, task);
            if (!log) queued.delete(row.id);
          }
          if (directorySyncError) throw directorySyncError;
        } while (pending.length);
      });
      for (const request of requests) request.resolve(successful);
    } catch (error) {
      for (const request of [...requests, ...pending.splice(0)])
        request.reject(error);
    } finally {
      draining = false;
      if (pending.length) kick();
    }
  }

  function kick() {
    if (draining) return;
    draining = true;
    void drain();
  }
  function submit(
    rows: readonly CronOccurrence[],
    replay = false,
  ): Promise<ReadonlySet<string>> {
    if (!rows.length) return Promise.resolve(new Set());
    const result = new Promise<ReadonlySet<string>>((resolve, reject) =>
      pending.push({ rows, replay, resolve, reject }),
    );
    kick();
    return result;
  }
  let recovering: Promise<Set<string>> | undefined;
  async function recover(): Promise<Set<string>> {
    for (const ids of interrupted) {
      await log?.drop(ids, "interrupted");
      interrupted.delete(ids);
    }
    const claimed = log ? orderedCronClaims(await log.claimed()) : [];
    const ids = new Set(claimed.map((row) => row.id));
    for (const id of settled) {
      if (!ids.has(id)) {
        queued.delete(id);
        settled.delete(id);
      }
    }
    await submit(
      claimed.filter(
        (row) =>
          !settled.has(row.id) &&
          (!queued.has(row.id) || projection.has(row.id)),
      ),
      true,
    );
    return new Set(
      claimed.filter((row) => row.trigger === "automatic").map((row) => row.id),
    );
  }
  function release(ids: readonly string[]) {
    for (const id of ids) {
      if (!settled.has(id)) queued.delete(id);
    }
  }
  async function settle(
    ids: readonly string[],
    commit: () => Promise<void> | undefined,
  ) {
    try {
      await Promise.all(ids.map((id) => projection.get(id)));
      if (log && ids.some((id) => !queued.has(id) || settled.has(id)))
        throw new Error("Cron occurrence is no longer queued for this turn");
      await commit();
      for (const id of ids) settled.add(id);
    } catch (error) {
      release(ids);
      throw error;
    }
  }
  return {
    submit,
    recover() {
      recovering ??= recover().finally(() => {
        recovering = undefined;
      });
      return recovering;
    },
    async projected(ids: readonly string[]) {
      await Promise.resolve();
      await Promise.all(ids.map((id) => projection.get(id)));
    },
    release,
    afterDispatch(ids: readonly string[]) {
      const batch = ids.map((id) => [id, queued.get(id)] as const);
      return () => {
        for (const [id, owner] of batch) {
          if (owner && queued.get(id) === owner) release([id]);
        }
      };
    },
    cancel(ids: readonly string[]) {
      return settle(ids, () => log?.drop(ids));
    },
    started(ids: readonly string[], turn: Turn) {
      return settle(ids, () => {
        if (options.canStart?.(turn) === false)
          throw new Error("Cron occurrence turn lease changed");
        return log?.started(ids, turn);
      });
    },
    async interruptStarted(ids: readonly string[]) {
      try {
        await log?.drop(ids, "interrupted");
      } catch (error) {
        interrupted.add(ids);
        throw error;
      }
    },
  };
}
