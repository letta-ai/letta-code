import {
  dispositionKey,
  durableTransaction,
  getLedger,
  syncMemoryFromDurable,
} from "./input-disposition";
import type {
  AcceptedInputDispositionEntry,
  ConversationRuntime,
  InputIdentity,
} from "./types";

export function snapshotInputTerminalConsumers(
  runtime: ConversationRuntime,
  identities: readonly InputIdentity[],
  initial: readonly string[],
): string[] {
  const keys = [
    ...new Set(
      identities.map((identity) => dispositionKey(runtime.key, identity)),
    ),
  ];
  const ledger = getLedger(runtime.listener);
  const collect = (
    lookup: (key: string) => AcceptedInputDispositionEntry | undefined,
  ) => {
    const consumers = new Set(initial);
    for (const key of keys) {
      const entry = lookup(key);
      for (const consumerId of entry?.queuedInput?.incoming
        .terminalConsumerIds ?? []) {
        consumers.add(consumerId);
      }
    }
    return [...consumers];
  };
  if (!ledger.persistentPath) return collect((key) => ledger.entries.get(key));
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return {
        result: collect((key) => store.entries[key]),
        changed: false,
      };
    },
    runtime.key,
  );
}
