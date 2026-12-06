import { debugWarn } from "@/utils/debug";
import { getActiveRuntime } from "@/websocket/listener/runtime";
import { runScopedRecovery } from "@/websocket/listener/scoped-recovery";
import { serializeInputAdmission } from "@/websocket/listener/state/input-output";
import type { ConversationRuntime } from "@/websocket/listener/types";

export function scheduleJournalQueueRefill(
  runtime: ConversationRuntime,
  capacityReleased: boolean,
): void {
  const { listener, key, agentId, conversationId } = runtime;
  const state = listener.acceptedInputDispositionLedger.journal?.store;
  const current = () =>
    getActiveRuntime() === listener && !listener.intentionallyClosed;
  if (!state || !current() || !listener.restoreDurableQueuedInputs) return;
  void runScopedRecovery(
    listener,
    JSON.stringify(["refill", key]),
    !capacityReleased,
    250,
    async () => {
      await serializeInputAdmission(listener, key, 0, async () => {
        const gate = state.pendingDurability(key);
        if (gate) await gate;
        if (!current()) return;
        const restored = await listener.restoreDurableQueuedInputs?.({
          agentId,
          conversationId,
        });
        if (restored && current()) listener.scheduleRestoredQueuePumps?.(key);
      });
      return null;
    },
  ).catch((error) => debugWarn("queue", "Scoped queue refill failed", error));
}
