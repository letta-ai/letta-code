import type {
  OriginatorIntentLog as AuthorityLog,
  OriginatorIntent,
} from "@/agent/mcp-originator-authority";
import type { CronOccurrence } from "@/cron/cron-fire";
import type {
  CommitTicket,
  StateOp,
} from "@/websocket/listener/state/journal-values";
import { INLINE_BYTES } from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";

export type ClaimedOccurrence = CronOccurrence & { state: "claimed" };
export type StartedOccurrence = {
  id: string;
  taskId: string;
  state: "started";
  epoch: number;
};
export interface JournalServiceLog<T> {
  read(id: string): T | undefined;
  entries(): IterableIterator<[string, T]>;
  putOp(id: string, value: T, scope?: string): StateOp;
  removeOp(id: string): StateOp;
  apply(ops: readonly StateOp[]): CommitTicket;
  durable(ticket: CommitTicket): Promise<void>;
}
export type OriginatorIntentLog = JournalServiceLog<OriginatorIntent>;
export type CronOccurrenceLog = JournalServiceLog<
  ClaimedOccurrence | StartedOccurrence
>;
function serviceLog<T>(
  store: ListenerStateStore,
  table: string,
): JournalServiceLog<T> {
  const cache = new WeakMap<StateOp, T>();
  function decode(row: StateOp): T {
    const cached = cache.get(row);
    if (cached !== undefined) return cached;
    if (typeof row.value !== "string")
      throw new Error("Invalid journal service record");
    const result = Object.freeze(JSON.parse(row.value));
    cache.set(row, result);
    return result;
  }
  return {
    read(id) {
      const row = store.read(table, id);
      return row ? decode(row) : undefined;
    },
    *entries() {
      for (const row of store.rows(table)) yield [row.key, decode(row)];
    },
    putOp(id, value, scope = "") {
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json) > INLINE_BYTES)
        throw new Error("Journal service record exceeds the inline limit");
      return { table, key: id, scope, value: json };
    },
    removeOp(id) {
      return {
        table,
        key: id,
        scope: store.read(table, id)?.scope ?? "",
        value: null,
      };
    },
    apply(ops) {
      return store.apply(store.revision, ops);
    },
    durable(ticket) {
      return store.durable(ticket);
    },
  };
}
const logs = new WeakMap<
  ListenerStateStore,
  ReturnType<typeof originatorLog>
>();
function originatorLog(store: ListenerStateStore) {
  const log = serviceLog<OriginatorIntent>(store, "originator_intents");
  const view = {
    get: log.read,
    get size() {
      return store.rowCount("originator_intents");
    },
    [Symbol.iterator]: log.entries,
  };
  const authority: AuthorityLog = {
    pending: () => view,
    put(id, intent) {
      log.apply([
        log.putOp(id, intent, store.read("originator_intents", id)?.scope),
      ]);
    },
    remove(id, intent) {
      if (log.read(id) === intent) log.apply([log.removeOp(id)]);
    },
    durable: () => store.durable(store.tableTicket("originator_intents")),
  };
  return { ...log, authority };
}
export function createOriginatorIntentLog(store: ListenerStateStore) {
  let log = logs.get(store);
  if (!log) {
    log = originatorLog(store);
    logs.set(store, log);
  }
  return log;
}
export function createCronOccurrenceLog(
  store: ListenerStateStore,
): CronOccurrenceLog {
  return serviceLog(store, "cron_occurrences");
}
