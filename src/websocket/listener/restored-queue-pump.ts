import { getOrCreateProcessTransport } from "./connection";
import { scheduleQueuePump } from "./queue";
import { getActiveRuntime } from "./runtime";
import type {
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

export function createRestoredQueuePumpWake(
  runtime: ListenerRuntime,
  options: StartListenerOptions,
  processQueuedTurn: ProcessQueuedTurn,
): (scopeKey?: string) => void {
  return (scopeKey) => {
    if (runtime !== getActiveRuntime() || runtime.intentionallyClosed) return;
    const processTransport = getOrCreateProcessTransport(runtime);
    const candidates =
      scopeKey === undefined
        ? runtime.conversationRuntimes.values()
        : [runtime.conversationRuntimes.get(scopeKey)];
    for (const conversationRuntime of candidates) {
      if (conversationRuntime?.queueRuntime?.isEmpty === false) {
        scheduleQueuePump(
          conversationRuntime,
          processTransport,
          options,
          processQueuedTurn,
        );
      }
    }
  };
}
