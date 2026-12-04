import type { CronOccurrence, CronOccurrenceLog } from "@/cron/cron-fire";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import {
  type ClaimedOccurrence,
  createCronOccurrenceLog,
} from "@/websocket/listener/state/journal-service-logs";
import type { StateOp } from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type { CronTurnStart } from "@/websocket/listener/types";

export function journalCronLog(
  store: ListenerStateStore,
): CronOccurrenceLog<CronTurnStart> {
  const log = createCronOccurrenceLog(store);
  async function write(ops: StateOp[]) {
    if (ops.length) await log.durable(log.apply(ops));
  }
  return {
    async claim(rows) {
      const staged: StateOp[] = [];
      for (const row of rows) {
        const value = await store.values.prepareJson(
          { ...row, state: "claimed" },
          Infinity,
        );
        staged.push({
          table: "cron_occurrences",
          scope: getConversationRuntimeKey(row.agentId, row.conversationId),
          key: row.id,
          value,
        });
      }
      const claims = [
        ...new Map(staged.map((op) => [op.key, op])).values(),
      ].filter((op) => !store.read(op.table, op.key));
      await write(claims);
      return claims.map((op) => op.key);
    },
    async claimed() {
      const claimed: CronOccurrence[] = [];
      const retired: StateOp[] = [];
      for (const row of store.rows("cron_occurrences")) {
        if (row.value === null) throw new Error("Missing cron occurrence");
        const item = JSON.parse(await store.values.read(row.value)) as
          | ClaimedOccurrence
          | { state: "started"; epoch: number };
        if (item.state === "claimed") {
          const { state: _, ...occurrence } = item;
          if (
            occurrence.id !== row.key ||
            getConversationRuntimeKey(
              occurrence.agentId,
              occurrence.conversationId,
            ) !== row.scope
          )
            throw new Error("Invalid cron occurrence");
          if (store.read(row.table, row.key) === row) claimed.push(occurrence);
        } else if (
          item.state === "started" &&
          item.epoch < store.lease.owner.epoch
        ) {
          retired.push(row);
        } else if (item.state !== "started")
          throw new Error("Invalid cron occurrence state");
      }
      await write(
        retired
          .filter((row) => store.read(row.table, row.key) === row)
          .map((row) => log.removeOp(row.key)),
      );
      return claimed;
    },
    async started(ids, { runtime }) {
      for (const id of ids) {
        const row = store.read("cron_occurrences", id);
        if (
          !row ||
          row.scope !== runtime.key ||
          typeof row.value !== "string" ||
          log.read(id)?.state !== "started"
        )
          throw new Error("Cron occurrence has no durable turn");
      }
      await write(ids.map((id) => log.removeOp(id)));
    },
    async drop(ids) {
      await write(ids.map((id) => log.removeOp(id)));
    },
  };
}
