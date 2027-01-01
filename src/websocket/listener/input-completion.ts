import { dispositionKey, getLedger } from "./input-disposition";
import type { ConversationRuntime, InputIdentity } from "./types";

export function completeInputDispositions(
  runtime: ConversationRuntime,
  identities: readonly InputIdentity[],
  initial: readonly string[],
): string[] {
  const ledger = getLedger(runtime.listener);
  const consumers = new Set(initial);
  for (const identity of identities) {
    const entry = ledger.entries.get(dispositionKey(runtime.key, identity));
    if (!entry) continue;
    for (const id of entry.queuedInput?.incoming.terminalConsumerIds ?? [])
      consumers.add(id);
    delete entry.queuedInput;
    entry.replayCompleted = true;
  }
  return [...consumers];
}
