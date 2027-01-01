import type {
  AcceptedInputDispositionEntry,
  AcceptedInputDispositionLedger,
} from "./types";

export function removeDispositionCapacityEntry(
  ledger: AcceptedInputDispositionLedger,
  entry: AcceptedInputDispositionEntry,
): void {
  const next = (ledger.scopeCounts.get(entry.runtimeKey) ?? 1) - 1;
  if (next === 0) ledger.scopeCounts.delete(entry.runtimeKey);
  else ledger.scopeCounts.set(entry.runtimeKey, next);
}

export function compactDispositionExpiryQueue(
  ledger: AcceptedInputDispositionLedger,
): void {
  const remaining = ledger.expiryQueue.length - ledger.expiryQueueHead;
  if (remaining < 1024 || remaining <= ledger.entries.size * 2 + 1024) return;
  ledger.expiryQueue = ledger.expiryQueue
    .slice(ledger.expiryQueueHead)
    .filter((expiry) => {
      const entry = ledger.entries.get(expiry.key);
      return entry?.generation === expiry.generation;
    });
  ledger.expiryQueueHead = 0;
}
