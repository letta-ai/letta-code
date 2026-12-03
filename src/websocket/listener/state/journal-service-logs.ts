import type {
  CommitTicket,
  StateOp,
} from "@/websocket/listener/state/journal-values";
import { INLINE_BYTES } from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";

export type OriginatorIntent = {
  floor?: number;
  retiringTo: "terminal" | "headerless";
  at: number;
};
export type CronOccurrence = {
  taskId: string;
  state: "claimed" | "started";
  text: string;
  at: number;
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
export type CronOccurrenceLog = JournalServiceLog<CronOccurrence>;
function serviceLog<T>(
  store: ListenerStateStore,
  table: string,
): JournalServiceLog<T> {
  function decode(row: StateOp): T {
    if (typeof row.value !== "string")
      throw new Error("Invalid journal service record");
    return JSON.parse(row.value);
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
export function createOriginatorIntentLog(
  store: ListenerStateStore,
): OriginatorIntentLog {
  return serviceLog(store, "originator_intents");
}
export function createCronOccurrenceLog(
  store: ListenerStateStore,
): CronOccurrenceLog {
  return serviceLog(store, "cron_occurrences");
}
