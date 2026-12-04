import {
  mergedOriginatorIntent,
  type OriginatorIntent,
} from "@/agent/mcp-originator-authority";
import { mcpOriginatorGeneration } from "@/agent/mcp-originator-tokens";
import { createOriginatorIntentLog } from "@/websocket/listener/state/journal-service-logs";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type { JournalCompanion } from "@/websocket/listener/state/turn-input-header";

export function planRetirements(
  store: ListenerStateStore | undefined,
  scope: string,
  ids: Iterable<string | undefined>,
  retiringTo: OriginatorIntent["retiringTo"],
): JournalCompanion | undefined {
  if (!store) return;

  const pending = new Map<string, OriginatorIntent>();
  for (const id of ids) {
    if (!id || pending.has(id)) continue;
    const intent = mergedOriginatorIntent(
      createOriginatorIntentLog(store).read(id),
      retiringTo,
      mcpOriginatorGeneration(id),
      Date.now(),
    );
    pending.set(id, intent);
  }
  if (!pending.size) return;
  const log = createOriginatorIntentLog(store);
  return {
    ops: [...pending].map(([id, row]) => log.putOp(id, row, scope)),
  };
}
