import { randomUUID } from "node:crypto";
import { editCronStore } from "./cron-store";
import type { CronFileData, CronTask } from "./cron-task-data";
import { projectTaskQueued } from "./cron-task-data";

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
  drop(ids: readonly string[]): Promise<void>;
}

export function cronOccurrenceId(
  taskId: string,
  intended: Date,
  trigger: CronOccurrence["trigger"],
): string {
  return `${taskId}@${trigger === "manual" ? `manual:${randomUUID()}` : intended.toISOString()}`;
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
  projected: (row: CronOccurrence, task: CronTask) => void;
  skipped: (row: CronOccurrence) => Promise<void>;
  accepts: (row: CronOccurrence) => boolean;
  holdsLease?: (data: CronFileData) => boolean;
  canStart?: (turn: Turn) => boolean;
  transaction?: typeof editCronStore;
}) {
  const { log } = options;
  const pending: FireRequest[] = [];
  const queued = new Set<string>();
  const handedOff = new Set<string>();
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
          const previous = new Map<string, string>();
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
                if (
                  !task ||
                  task.status === "paused" ||
                  task.status === "cancelled" ||
                  task.status === "missed"
                ) {
                  await options.skipped(row);
                  await log?.drop([row.id]);
                  blockedTasks.delete(row.taskId);
                } else {
                  replay.set(row.id, row);
                }
              } else if (
                task &&
                (task.status === "active" ||
                  (row.trigger === "manual" && task.status === "paused")) &&
                !blockedTasks.has(task.id) &&
                task.last_occurrence_id !== row.id &&
                !claims.has(row.id)
              ) {
                claims.set(row.id, {
                  ...row,
                  previousOccurrenceId:
                    previous.get(task.id) ?? task.last_occurrence_id,
                });
                previous.set(task.id, row.id);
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
              queued.add(row.id);
            }
            blockedTasks.delete(task.id);
            const unfiredOneOff =
              row.trigger === "automatic" &&
              !task.recurring &&
              task.status === "active";
            if (
              task.last_occurrence_id !== row.id &&
              (accepted.has(row.id) ||
                unfiredOneOff ||
                task.last_occurrence_id === row.previousOccurrenceId)
            ) {
              projectTaskQueued(task, row.trigger, new Date(row.at));
              task.last_occurrence_id = row.id;
              draft.changed = true;
            }
            projected.push([row, task]);
          }
          const published = publish();
          for (const [row] of projected) projection.set(row.id, published);
          try {
            await published;
          } catch (error) {
            if (log)
              for (const [row] of projected) blockedTasks.add(row.taskId);
            throw error;
          }
          for (const [row, task] of projected) {
            projection.delete(row.id);
            successful.add(row.id);
            options.projected(row, task);
            if (!log) queued.delete(row.id);
          }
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
  return {
    submit,
    async recover(): Promise<Set<string>> {
      const claimed = log ? orderedCronClaims(await log.claimed()) : [];
      const ids = new Set(claimed.map((row) => row.id));
      for (const id of handedOff) {
        if (!ids.has(id)) {
          queued.delete(id);
          handedOff.delete(id);
        }
      }
      await submit(
        claimed.filter((row) => !queued.has(row.id) || projection.has(row.id)),
        true,
      );
      return new Set(
        claimed
          .filter((row) => row.trigger === "automatic")
          .map((row) => row.taskId),
      );
    },
    async projected(ids: readonly string[]) {
      await Promise.resolve();
      await Promise.all(ids.map((id) => projection.get(id)));
    },
    async started(ids: readonly string[], turn: Turn) {
      try {
        await Promise.all(ids.map((id) => projection.get(id)));
        if (options.canStart?.(turn) === false)
          throw new Error("Cron occurrence turn lease changed");
        await log?.started(ids, turn);
        for (const id of ids) handedOff.add(id);
      } catch (error) {
        for (const id of ids) queued.delete(id);
        throw error;
      }
    },
  };
}
