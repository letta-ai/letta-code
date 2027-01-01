import {
  ACCEPTED_INPUT_DISPOSITION_TTL_MS,
  dispositionKey,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
} from "@/websocket/listener/input-disposition-schema";

export {
  ACCEPTED_INPUT_DISPOSITION_TTL_MS,
  dispositionKey,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
} from "@/websocket/listener/input-disposition-schema";

import {
  compactDispositionExpiryQueue,
  removeDispositionCapacityEntry,
} from "./input-disposition-capacity";
import { expireDispositionEntries } from "./input-disposition-expiry";

import type {
  AcceptedInputDisposition,
  AcceptedInputDispositionLedger,
  ConversationRuntime,
  IncomingMessage,
  InputDispositionReservation,
  InputIdentity,
  ListenerRuntime,
} from "./types";

export function ordinaryInputIdentity(
  clientMessageId: string | undefined,
): InputIdentity | undefined {
  return clientMessageId ? { domain: "input", id: clientMessageId } : undefined;
}
export function teleportInputIdentity(teleportId: string): InputIdentity {
  return { domain: "teleport", id: teleportId };
}

export function createAcceptedInputDispositionLedger(): AcceptedInputDispositionLedger {
  return {
    entries: new Map(),
    scopeCounts: new Map(),
    expiryQueue: [],
    expiryQueueHead: 0,
    nextGeneration: 0,
  };
}
export function getLedger(
  listener: ListenerRuntime,
): AcceptedInputDispositionLedger {
  listener.acceptedInputDispositionLedger ??=
    createAcceptedInputDispositionLedger();
  return listener.acceptedInputDispositionLedger;
}

export function deleteCurrentEntry(
  ledger: AcceptedInputDispositionLedger,
  key: string,
  generation?: number,
): boolean {
  const entry = ledger.entries.get(key);
  if (!entry || (generation !== undefined && entry.generation !== generation)) {
    return false;
  }
  ledger.entries.delete(key);
  removeDispositionCapacityEntry(ledger, entry);
  compactDispositionExpiryQueue(ledger);
  return true;
}

export function expireAcceptedInputDispositions(
  ledger: AcceptedInputDispositionLedger,
  now: number,
): void {
  expireDispositionEntries(
    ledger,
    now,
    ACCEPTED_INPUT_DISPOSITION_TTL_MS,
    (key, generation) => deleteCurrentEntry(ledger, key, generation),
  );
}

export type InputDispositionAdmission =
  | { kind: "untracked" }
  | { kind: "duplicate"; disposition: AcceptedInputDisposition }
  | { kind: "reserved"; reservation: InputDispositionReservation }
  | { kind: "full"; reason?: string };

export function reserveInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): InputDispositionAdmission {
  if (!identity) return { kind: "untracked" };
  const ledger = getLedger(runtime.listener);
  const key = dispositionKey(runtime.key, identity);

  const now = Date.now();
  expireAcceptedInputDispositions(ledger, now);
  const existing = ledger.entries.get(key);
  if (existing) {
    if (existing.disposition) {
      return { kind: "duplicate", disposition: existing.disposition };
    }
    return { kind: "full" };
  }
  if (
    ledger.entries.size >= MAX_ACCEPTED_INPUT_DISPOSITIONS ||
    (ledger.scopeCounts.get(runtime.key) ?? 0) >=
      MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE
  ) {
    return { kind: "full" };
  }
  const generation = ++ledger.nextGeneration;
  ledger.entries.set(key, {
    disposition: null,
    acceptedAt: now,
    expiresAt: Number.POSITIVE_INFINITY,
    runtimeKey: runtime.key,
    generation,
  });
  ledger.scopeCounts.set(
    runtime.key,
    (ledger.scopeCounts.get(runtime.key) ?? 0) + 1,
  );
  return {
    kind: "reserved",
    reservation: { key, generation, runtimeKey: runtime.key },
  };
}

export function commitInputDisposition(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
  disposition: AcceptedInputDisposition,
  queuedInput?: { incoming: IncomingMessage; actingUserId?: string },
): boolean {
  if (!reservation) return true;
  const ledger = getLedger(runtime.listener);
  const entry = ledger.entries.get(reservation.key);
  if (
    entry?.generation !== reservation.generation ||
    entry.runtimeKey !== runtime.key
  ) {
    return false;
  }
  if (entry.disposition) return true;
  const acceptedAt = Date.now();
  entry.acceptedAt = acceptedAt;
  entry.expiresAt = acceptedAt + ACCEPTED_INPUT_DISPOSITION_TTL_MS;
  entry.disposition = disposition;
  if (queuedInput)
    entry.queuedInput = {
      incoming: {
        terminalConsumerIds: queuedInput.incoming.terminalConsumerIds,
        mcpOriginatorSuperRunId: queuedInput.incoming.mcpOriginatorSuperRunId,
      },
    };
  ledger.expiryQueue.push({
    key: reservation.key,
    expiresAt: entry.expiresAt,
    generation: entry.generation,
  });
  return true;
}

export function getInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): AcceptedInputDisposition | undefined {
  if (!identity) return undefined;
  const ledger = getLedger(runtime.listener);
  const key = dispositionKey(runtime.key, identity);
  expireAcceptedInputDispositions(ledger, Date.now());
  return ledger.entries.get(key)?.disposition ?? undefined;
}

export function rememberInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
  disposition: AcceptedInputDisposition,
  queuedInput?: { incoming: IncomingMessage; actingUserId?: string },
): boolean {
  const admission = reserveInputDisposition(runtime, identity);
  if (admission.kind === "duplicate") return true;
  if (admission.kind === "full") return false;
  if (admission.kind === "reserved") {
    return commitInputDisposition(
      runtime,
      admission.reservation,
      disposition,
      queuedInput,
    );
  }
  return true;
}

export function forgetQueuedInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): boolean {
  return forgetQueuedInputDispositions(runtime, identity ? [identity] : []);
}

export function forgetQueuedInputDispositions(
  runtime: ConversationRuntime,
  identities: readonly InputIdentity[],
): boolean {
  if (identities.length === 0) return true;
  const ledger = runtime.listener.acceptedInputDispositionLedger;
  if (!ledger) return true;
  const keys = [
    ...new Set(
      identities.map((identity) => dispositionKey(runtime.key, identity)),
    ),
  ];
  for (const key of keys) {
    const entry = ledger.entries.get(key);
    if (
      entry?.disposition === "queued" ||
      (entry?.disposition === "started" && entry.queuedInput)
    ) {
      deleteCurrentEntry(ledger, key);
    }
  }
  return true;
}

export function markQueuedInputDispositionsStarted(
  runtime: ConversationRuntime,
  identities: readonly InputIdentity[],
): boolean {
  const ledger = getLedger(runtime.listener);
  const keys = [
    ...new Set(
      identities.map((identity) => dispositionKey(runtime.key, identity)),
    ),
  ];
  for (const key of keys) {
    const entry = ledger.entries.get(key);
    if (entry?.disposition === "queued") entry.disposition = "started";
  }
  return true;
}
