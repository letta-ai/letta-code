import { loadFinalizedInputDispositionKeys } from "@/websocket/listener/input-disposition";
import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import type { ListenerRuntime } from "@/websocket/listener/types";

export function evictFinalizedQueuedInputs(
  listener: ListenerRuntime,
  scopeKey?: string,
): number {
  const runtimes = scopeKey
    ? [listener.conversationRuntimes.get(scopeKey)]
    : [...listener.conversationRuntimes.values()];
  let finalized: Set<string> | undefined;
  let evicted = 0;
  for (const runtime of runtimes) {
    if (!runtime?.queueRuntime) continue;
    for (const item of runtime.queueRuntime.items) {
      const identities = runtime.queuedMessagesByItemId.get(
        item.id,
      )?.durableInputIdentities;
      if (!identities?.length) continue;
      finalized ??= loadFinalizedInputDispositionKeys(listener, scopeKey);
      if (
        identities.every((identity) =>
          finalized?.has(dispositionKey(runtime.key, identity)),
        ) &&
        runtime.queueRuntime.withdrawItem(item.id)
      )
        evicted += 1;
    }
  }
  return evicted;
}
