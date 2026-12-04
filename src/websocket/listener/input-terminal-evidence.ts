import {
  dispositionKey,
  durableTransaction,
  getLedger,
  syncMemoryFromDurable,
} from "./input-disposition";
import type {
  AcceptedInputDispositionEntry,
  DurablePreparedInputTerminal,
  InputIdentity,
  InterruptedTerminalAuthority,
  ListenerRuntime,
} from "./types";

export function hasCompletedInputTerminalRevision(
  listener: ListenerRuntime,
  runtimeKey: string,
  identities: readonly InputIdentity[],
  revision: string,
): boolean {
  if (identities.length === 0) return false;
  const ledger = getLedger(listener);
  const keys = identities.map((identity) =>
    dispositionKey(runtimeKey, identity),
  );
  const matches = (entries: Map<string, AcceptedInputDispositionEntry>) =>
    keys.every(
      (key) => entries.get(key)?.completedTerminalRevision === revision,
    );
  if (!ledger.persistentPath) return matches(ledger.entries);
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return { result: matches(ledger.entries), changed: false };
    },
    runtimeKey,
  );
}

export function hasCompletedInputTerminalAuthority(
  listener: ListenerRuntime,
  runtimeKey: string,
  identities: readonly InputIdentity[],
  authority: InterruptedTerminalAuthority,
): boolean {
  if (identities.length === 0) return false;
  const ledger = getLedger(listener);
  const keys = identities.map((identity) =>
    dispositionKey(runtimeKey, identity),
  );
  const matches = (entries: Map<string, AcceptedInputDispositionEntry>) =>
    keys.every((key) => {
      const completed = entries.get(key)?.completedTerminalAuthority;
      return (
        completed?.interruptedRevision === authority.interruptedRevision &&
        completed.authorityRevision === authority.authorityRevision &&
        completed.recoveryLineageId === authority.recoveryLineageId &&
        (authority.terminalIdentity === undefined ||
          completed.terminalIdentity === authority.terminalIdentity) &&
        (authority.preparationSequence === undefined ||
          completed.preparationSequence === authority.preparationSequence)
      );
    });
  if (!ledger.persistentPath) return matches(ledger.entries);
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return { result: matches(ledger.entries), changed: false };
    },
    runtimeKey,
  );
}

export function recordCompletedTerminalAuthority(
  entry: AcceptedInputDispositionEntry,
  owner: DurablePreparedInputTerminal["owner"],
  publicationClaimed = false,
): void {
  if (!owner.interruptedRevision) return;
  entry.completedTerminalRevision = owner.interruptedRevision;
  entry.completedTerminalAuthority = {
    interruptedRevision: owner.interruptedRevision,
    authorityRevision:
      owner.interruptedAuthorityRevision ?? owner.interruptedRevision,
    ...(owner.recoveryLineageId
      ? { recoveryLineageId: owner.recoveryLineageId }
      : {}),
    ...(owner.terminalIdentity
      ? { terminalIdentity: owner.terminalIdentity }
      : {}),
    ...(owner.preparationSequence !== undefined
      ? { preparationSequence: owner.preparationSequence }
      : {}),
    ...(publicationClaimed ? { publicationClaimed: true } : {}),
  };
}
