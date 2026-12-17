import {
  ACCEPTED_INPUT_DISPOSITION_TTL_MS,
  type DurableStore,
  dispositionKey,
  emptyDurableStore,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
  parseDispositionKey,
  validateDurableStore,
} from "@/websocket/listener/input-disposition-schema";
import { InputJournalByteCapacityError } from "@/websocket/listener/state/journal-input-ledger";
import {
  inputOtids,
  type JournalCompanion,
  planTurnInput,
} from "@/websocket/listener/state/turn-input-header";
import { turnCommitTicket } from "@/websocket/listener/state/turn-scope";

export {
  ACCEPTED_INPUT_DISPOSITION_TTL_MS,
  type DurableStore,
  dispositionKey,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
} from "@/websocket/listener/input-disposition-schema";

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { getServerUrl } from "@/backend/api/server-url";
import { reportFilesystemDiskFull } from "@/telemetry/sandbox-failure-reporting";
import { withDiskReserveRetry } from "@/utils/disk-reserve";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import { pruneExpiredEntries } from "@/websocket/listener/input-disposition-retention";
import { getConversationRuntimeKey } from "@/websocket/listener/runtime";
import { copyInputJson } from "@/websocket/listener/state/journal-json";
import {
  acquireDurableFileLock,
  currentDurableLockOwner,
  durableLockOwnerIsAlive,
  fsyncDirectory,
  type DurableLockOwner as ProcessOwner,
} from "./durable-file-lock";
import {
  activeDispositionCount,
  compactDispositionExpiryQueue,
  countCapacityEntries,
  rebuildDispositionCapacityCounts,
  removeDispositionCapacityEntry,
} from "./input-disposition-capacity";
import { expireDispositionEntries } from "./input-disposition-expiry";
import { inputDispositionPersistentPath } from "./input-disposition-path";

import type {
  AcceptedInputDisposition,
  AcceptedInputDispositionEntry,
  AcceptedInputDispositionLedger,
  ConversationRuntime,
  DurableQueuedInput,
  InputDispositionReservation,
  InputIdentity,
  ListenerRuntime,
} from "./types";

const LOCK_WAIT_MS = 2_000;
export function ordinaryInputIdentity(
  clientMessageId: string | undefined,
): InputIdentity | undefined {
  return clientMessageId ? { domain: "input", id: clientMessageId } : undefined;
}
export function teleportInputIdentity(teleportId: string): InputIdentity {
  return { domain: "teleport", id: teleportId };
}

export { inputDispositionPersistentPath } from "./input-disposition-path";

function defaultPersistentPath(): string | null {
  if (process.env.NODE_ENV === "test") return null;
  let serverUrl: string;
  try {
    serverUrl = getServerUrl();
  } catch {
    serverUrl = process.env.LETTA_BASE_URL ?? "uninitialized";
  }
  return inputDispositionPersistentPath(serverUrl);
}

export function createAcceptedInputDispositionLedger(options?: {
  persistentPath?: string | null;
}): AcceptedInputDispositionLedger {
  return {
    ...(options && "persistentPath" in options
      ? { explicitStorage: true }
      : {}),
    entries: new Map(),
    scopeCounts: new Map(),
    quarantinedCount: 0,
    expiryQueue: [],
    expiryQueueHead: 0,
    nextGeneration: 0,
    abandonedReservations: new Map(),
    persistentPath:
      options && "persistentPath" in options
        ? (options.persistentPath ?? null)
        : defaultPersistentPath(),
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

function readDurableStore(path: string): DurableStore {
  if (!existsSync(path)) return emptyDurableStore();
  const size = statSync(path).size;
  if (size > MAX_INPUT_DISPOSITION_STORE_BYTES) {
    throw new Error("Accepted-input disposition store exceeds its size limit");
  }
  return validateDurableStore(JSON.parse(readFileSync(path, "utf8")));
}

function prepareStateDirectory(path: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writeDurableStore(path: string, store: DurableStore): void {
  prepareStateDirectory(path);
  const serialized = JSON.stringify(store);
  if (Buffer.byteLength(serialized) > MAX_INPUT_DISPOSITION_STORE_BYTES) {
    throw new Error("Accepted-input disposition store exceeds its size limit");
  }
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, serialized, { mode: 0o600, flag: "wx" });
    const fd = openSync(temporaryPath, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSyncWithRetry(temporaryPath, path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    try {
      unlinkSync(temporaryPath);
      fsyncDirectory(dirname(path));
    } catch {}
    throw error;
  }
}

function currentProcessOwner(): ProcessOwner {
  return currentDurableLockOwner();
}

function isOwnerAlive(owner: ProcessOwner): boolean {
  return durableLockOwnerIsAlive(owner);
}

function acquireLock(path: string, waitMs = LOCK_WAIT_MS): () => void {
  prepareStateDirectory(path);
  return acquireDurableFileLock(path, { waitMs });
}

function pruneDurableStore(store: DurableStore, now: number): boolean {
  let changed = pruneExpiredEntries(store, now);
  for (const [key, reservation] of Object.entries(store.reservations)) {
    if (!isOwnerAlive(reservation)) {
      delete store.reservations[key];
      changed = true;
    }
  }
  return changed;
}

export function durableTransaction<T>(
  source: AcceptedInputDispositionLedger | string,
  transaction: (store: DurableStore) => { result: T; changed: boolean },
  scope?: string | { agentId: string | null; conversationId: string },
  companion?: JournalCompanion,
): T {
  if (typeof source !== "string" && source.journal) {
    const key =
      typeof scope === "object"
        ? getConversationRuntimeKey(scope.agentId, scope.conversationId)
        : scope;
    return source.journal.transact(
      transaction,
      pruneExpiredEntries,
      key,
      companion,
    );
  }
  const path = typeof source === "string" ? source : source.persistentPath;
  if (!path) throw new Error("Missing persistent path");
  return withDiskReserveRetry(path, () => {
    const release = acquireLock(path);
    try {
      const store = readDurableStore(path);
      const pruned = pruneDurableStore(store, Date.now());
      const { result, changed } = transaction(store);
      if (pruned || changed) writeDurableStore(path, store);
      return result;
    } finally {
      release();
    }
  });
}

export function syncMemoryFromDurable(
  ledger: AcceptedInputDispositionLedger,
  store: DurableStore,
): void {
  if (ledger.journal) return;
  ledger.entries.clear();
  ledger.expiryQueue = [];
  ledger.expiryQueueHead = 0;
  ledger.nextGeneration = store.nextGeneration;
  for (const [key, abandoned] of ledger.abandonedReservations) {
    const reservation = store.reservations[key];
    if (
      !reservation ||
      reservation.token !== abandoned.token ||
      reservation.generation !== abandoned.generation
    ) {
      ledger.abandonedReservations.delete(key);
    }
  }
  for (const [key, entry] of Object.entries(store.entries)) {
    ledger.entries.set(key, { ...entry });
    ledger.expiryQueue.push({
      key,
      expiresAt: entry.expiresAt,
      generation: entry.generation,
    });
  }
  rebuildDispositionCapacityCounts(ledger);
  ledger.expiryQueue.sort((left, right) => left.expiresAt - right.expiresAt);
}

export type InputDispositionAdmission =
  | { kind: "untracked" }
  | { kind: "duplicate"; disposition: AcceptedInputDisposition }
  | { kind: "reserved"; reservation: InputDispositionReservation }
  | { kind: "full"; reason?: string };

function legacyCapacityAvailable(
  store: DurableStore,
  runtimeKey: string,
): boolean {
  const entries = Object.values(store.entries);
  const scopeCount = entries
    .filter((entry) => entry.runtimeKey === runtimeKey)
    .filter((entry) => !entry.legacyAuthorityQuarantine).length;
  const reservedScopeCount = Object.values(store.reservations).filter(
    (entry) => entry.runtimeKey === runtimeKey,
  ).length;
  return !(
    countCapacityEntries(entries) + Object.keys(store.reservations).length >=
      MAX_ACCEPTED_INPUT_DISPOSITIONS ||
    scopeCount + reservedScopeCount >= MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE
  );
}

function durableAdmission<T>(
  ledger: AcceptedInputDispositionLedger,
  admit: (store: DurableStore) => { result: T; changed: boolean },
  scope?: string,
  companion?: JournalCompanion,
): T {
  try {
    return durableTransaction(ledger, admit, scope, companion);
  } catch (error) {
    if (
      !ledger.journal ||
      scope === undefined ||
      !(error instanceof InputJournalByteCapacityError)
    )
      throw error;
    return durableTransaction(ledger, admit, undefined, companion);
  }
}

function reserveDurably(
  ledger: AcceptedInputDispositionLedger,
  runtime: ConversationRuntime,
  key: string,
): InputDispositionAdmission {
  const runtimeKey = runtime.key;
  try {
    if (!ledger.persistentPath) throw new Error("Missing persistent path");
    const result = durableAdmission<InputDispositionAdmission>(
      ledger,
      (store) => {
        syncMemoryFromDurable(ledger, store);
        const existing = store.entries[key];
        if (existing) {
          if (!existing.disposition) {
            throw new Error("Durable disposition entry is uncommitted");
          }
          return {
            result: { kind: "duplicate", disposition: existing.disposition },
            changed: false,
          };
        }
        const heldReservation = store.reservations[key];
        const abandoned = ledger.abandonedReservations.get(key);
        if (
          heldReservation &&
          abandoned &&
          heldReservation.generation === abandoned.generation &&
          heldReservation.token === abandoned.token
        ) {
          delete store.reservations[key];
        } else if (heldReservation) {
          return { result: { kind: "full" }, changed: false };
        }
        if (
          !(
            ledger.journal?.canReserve(
              runtimeKey,
              key,
              Boolean(heldReservation),
            ) ?? legacyCapacityAvailable(store, runtimeKey)
          )
        )
          return { result: { kind: "full" }, changed: false };
        const generation = ++store.nextGeneration;
        const owner = ledger.journal?.owner ?? currentProcessOwner();
        store.reservations[key] = { runtimeKey, generation, ...owner };
        if (!ledger.journal) ledger.nextGeneration = generation;
        return {
          result: {
            kind: "reserved",
            reservation: {
              key,
              generation,
              runtimeKey,
              token: owner.token,
              ownerPid: owner.pid,
              ownerProcessStart: owner.processStart,
            },
          },
          changed: true,
        };
      },
      ledger.journal?.atServerLimit && !ledger.entries.has(key)
        ? undefined
        : runtimeKey,
    );
    if (result.kind === "reserved") ledger.abandonedReservations.delete(key);
    return result;
  } catch (error) {
    reportFilesystemDiskFull(
      error,
      runtime,
      "listener_input_ledger",
      ledger.persistentPath ? dirname(ledger.persistentPath) : undefined,
    );
    const message = error instanceof Error ? error.message : String(error);
    return { kind: "full", reason: `Input ledger unavailable: ${message}` };
  }
}

export function reserveAdmittedInput(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): InputDispositionAdmission {
  const journal = runtime.listener.acceptedInputDispositionLedger?.journal;
  if (!journal) return reserveInputDisposition(runtime, identity);
  const keyBytes = identity
    ? Buffer.byteLength(dispositionKey(runtime.key, identity))
    : 0;
  if (
    !journal.store.canAdmit(
      runtime.key,
      keyBytes + Buffer.byteLength(runtime.key),
    )
  ) {
    const disposition = getInputDisposition(runtime, identity);
    return disposition
      ? { kind: "duplicate", disposition }
      : {
          kind: "full",
          reason: "Input admission backlog is full. Retry this request.",
        };
  }
  return reserveInputDisposition(runtime, identity);
}

export function reserveInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): InputDispositionAdmission {
  if (!identity) return { kind: "untracked" };
  const ledger = getLedger(runtime.listener);
  const key = dispositionKey(runtime.key, identity);
  if (ledger.persistentPath) return reserveDurably(ledger, runtime, key);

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
    activeDispositionCount(ledger) >= MAX_ACCEPTED_INPUT_DISPOSITIONS ||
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

function makeQueuedInput(
  runtime: ConversationRuntime,
  identity: InputIdentity,
  queuedInput: Omit<DurableQueuedInput, "scope" | "identity"> | undefined,
): DurableQueuedInput | undefined {
  if (!queuedInput) return undefined;
  return {
    scope: {
      agentId: runtime.agentId,
      conversationId: runtime.conversationId,
    },
    identity,
    incoming: { ...queuedInput.incoming, durableInputIdentities: [identity] },
    ...(queuedInput.actingUserId
      ? { actingUserId: queuedInput.actingUserId }
      : {}),
  };
}

function serializeQueuedInput(
  ...args: Parameters<typeof makeQueuedInput>
): DurableQueuedInput | undefined {
  const payload = makeQueuedInput(...args);
  if (!payload) return;
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized) > MAX_DURABLE_QUEUED_INPUT_BYTES) {
    throw new Error("Queued input exceeds its durable size limit");
  }
  return JSON.parse(serialized) as DurableQueuedInput;
}

export function commitInputDisposition(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
  disposition: AcceptedInputDisposition,
  queuedInput?: Omit<DurableQueuedInput, "scope" | "identity">,
  prepared?: DurableQueuedInput,
  companion?: JournalCompanion,
): boolean {
  if (!reservation) {
    return !(
      disposition === "queued" && getLedger(runtime.listener).persistentPath
    );
  }
  const ledger = getLedger(runtime.listener);
  let durableQueuedInput: DurableQueuedInput | undefined;
  try {
    const [, domain, id] = parseDispositionKey(reservation.key);
    durableQueuedInput =
      prepared ?? serializeQueuedInput(runtime, { domain, id }, queuedInput);
  } catch {
    return false;
  }
  if (!durableQueuedInput && ledger.persistentPath) {
    return false;
  }
  if (ledger.persistentPath) {
    try {
      return durableAdmission(
        ledger,
        (store) => {
          const held = store.reservations[reservation.key];
          if (
            !held ||
            held.token !== reservation.token ||
            held.generation !== reservation.generation ||
            held.runtimeKey !== runtime.key
          ) {
            syncMemoryFromDurable(ledger, store);
            return { result: false, changed: false };
          }
          const acceptedAt = Date.now();
          store.entries[reservation.key] = {
            disposition,
            acceptedAt,
            expiresAt: acceptedAt + ACCEPTED_INPUT_DISPOSITION_TTL_MS,
            runtimeKey: runtime.key,
            generation: held.generation,
            ...(durableQueuedInput ? { queuedInput: durableQueuedInput } : {}),
          };
          delete store.reservations[reservation.key];
          syncMemoryFromDurable(ledger, store);
          return { result: true, changed: true };
        },
        runtime.key,
        companion,
      );
    } catch {
      return false;
    }
  }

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
  if (durableQueuedInput) entry.queuedInput = durableQueuedInput;
  ledger.expiryQueue.push({
    key: reservation.key,
    expiresAt: entry.expiresAt,
    generation: entry.generation,
  });
  return true;
}

export function commitAdmittedInput(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
  disposition: AcceptedInputDisposition,
  input: Omit<DurableQueuedInput, "scope" | "identity">,
  commit = commitInputDisposition,
): boolean | Promise<boolean> {
  const journal = getLedger(runtime.listener).journal;
  if (!journal || !reservation)
    return commit(runtime, reservation, disposition, input);
  const [, domain, id] = parseDispositionKey(reservation.key);
  try {
    const payload = copyInputJson(
      makeQueuedInput(runtime, { domain, id }, input),
    );
    if (!payload) return false;
    return journal.stageInputs([payload]).then(
      async (stage) => {
        using _stage = stage;
        if (
          runtime.listener.intentionallyClosed ||
          !commit(
            runtime,
            reservation,
            disposition,
            input,
            payload,
            disposition === "started"
              ? planTurnInput(
                  runtime,
                  [input.incoming],
                  [{ domain, id }],
                  inputOtids(input.incoming.messages),
                  input.actingUserId ?? input.incoming.actingUserId,
                )
              : undefined,
          )
        )
          return false;
        await journal.store.durable(turnCommitTicket(journal.store, runtime));
        return true;
      },
      () => false,
    );
  } catch {
    return false;
  }
}

export function getInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
): AcceptedInputDisposition | undefined {
  if (!identity) return undefined;
  const ledger = getLedger(runtime.listener);
  const key = dispositionKey(runtime.key, identity);
  if (ledger.persistentPath) {
    try {
      return durableTransaction(
        ledger,
        (store) => {
          syncMemoryFromDurable(ledger, store);
          return {
            result: store.entries[key]?.disposition ?? undefined,
            changed: false,
          };
        },
        runtime.key,
      );
    } catch {
      return undefined;
    }
  }
  expireAcceptedInputDispositions(ledger, Date.now());
  return ledger.entries.get(key)?.disposition ?? undefined;
}

export function rememberInputDisposition(
  runtime: ConversationRuntime,
  identity: InputIdentity | undefined,
  disposition: AcceptedInputDisposition,
  queuedInput?: Omit<DurableQueuedInput, "scope" | "identity">,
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
  if (ledger.persistentPath) {
    try {
      return durableTransaction(
        ledger,
        (store) => {
          let changed = false;
          for (const key of keys) {
            const entry = store.entries[key];
            if (
              entry?.disposition === "queued" ||
              (entry?.disposition === "started" && entry.queuedInput)
            ) {
              delete store.entries[key];
              changed = true;
            }
          }
          syncMemoryFromDurable(ledger, store);
          return { result: true, changed };
        },
        runtime.key,
      );
    } catch {
      return false;
    }
  }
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
  companion?: JournalCompanion,
  newInputs: readonly DurableQueuedInput[] = [],
): boolean {
  if (identities.length === 0 && !companion) return true;
  const ledger = getLedger(runtime.listener);
  const keys = [
    ...new Set(
      identities.map((identity) => dispositionKey(runtime.key, identity)),
    ),
  ];
  if (ledger.persistentPath) {
    try {
      return durableTransaction(
        ledger,
        (store) => {
          for (const payload of newInputs) {
            const key = dispositionKey(runtime.key, payload.identity);
            if (store.entries[key] || store.reservations[key])
              return { result: false, changed: false };
            const acceptedAt = Date.now();
            store.entries[key] = {
              generation: ++store.nextGeneration,
              runtimeKey: runtime.key,
              acceptedAt,
              expiresAt: acceptedAt + ACCEPTED_INPUT_DISPOSITION_TTL_MS,
              disposition: "queued",
              queuedInput: payload,
            };
          }
          const queuedKeys = keys.filter(
            (key) => store.entries[key]?.disposition === "queued",
          );
          if (
            queuedKeys.some(
              (key) => store.entries[key]?.queuedInput === undefined,
            )
          ) {
            syncMemoryFromDurable(ledger, store);
            return { result: false, changed: false };
          }
          for (const key of queuedKeys) {
            const entry = store.entries[key];
            if (!entry) throw new Error("Queued disposition vanished");
            entry.disposition = "started";
          }
          syncMemoryFromDurable(ledger, store);
          return { result: true, changed: queuedKeys.length > 0 };
        },
        runtime.key,
        companion,
      );
    } catch {
      return false;
    }
  }
  for (const key of keys) {
    const entry = ledger.entries.get(key);
    if (entry?.disposition === "queued") entry.disposition = "started";
  }
  return true;
}

export function requeueStartedInputDispositions(
  runtime: ConversationRuntime,
  identities: readonly InputIdentity[],
): boolean {
  if (identities.length === 0) return true;
  const ledger = getLedger(runtime.listener);
  const keys = [
    ...new Set(
      identities.map((identity) => dispositionKey(runtime.key, identity)),
    ),
  ];
  if (ledger.persistentPath) {
    try {
      return durableTransaction(
        ledger,
        (store) => {
          let changed = false;
          for (const key of keys) {
            const entry = store.entries[key];
            if (!entry?.queuedInput) {
              syncMemoryFromDurable(ledger, store);
              return { result: false, changed: false };
            }
            if (entry.disposition === "started") {
              entry.disposition = "queued";
              changed = true;
            }
          }
          syncMemoryFromDurable(ledger, store);
          return { result: true, changed };
        },
        runtime.key,
      );
    } catch {
      return false;
    }
  }
  for (const key of keys) {
    const entry = ledger.entries.get(key);
    if (!entry?.queuedInput) return false;
    if (entry.disposition === "started") entry.disposition = "queued";
  }
  return true;
}

export function loadDurableQueuedInputs(
  listener: ListenerRuntime,
): DurableQueuedInput[] {
  const ledger = getLedger(listener);
  if (!ledger.persistentPath) return [];
  return durableTransaction(ledger, (store) => {
    syncMemoryFromDurable(ledger, store);
    return {
      result: Object.values(store.entries).flatMap((entry) =>
        entry.queuedInput ? [structuredClone(entry.queuedInput)] : [],
      ),
      changed: false,
    };
  });
}

export function loadDurableQueuedInputEntries(
  listener: ListenerRuntime,
  scope?: string,
): Array<{
  disposition: AcceptedInputDisposition;
  payload: DurableQueuedInput;
}> {
  const ledger = getLedger(listener);
  const collect = (entries: Iterable<AcceptedInputDispositionEntry>) =>
    [...entries].flatMap((entry) =>
      entry.queuedInput && entry.disposition
        ? [
            {
              disposition: entry.disposition,
              payload: structuredClone(entry.queuedInput),
            },
          ]
        : [],
    );
  if (!ledger.persistentPath) return collect(ledger.entries.values());
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return {
        result: collect(Object.values(store.entries)),
        changed: false,
      };
    },
    scope,
  );
}

export function loadFinalizedInputDispositionKeys(
  listener: ListenerRuntime,
  scope?: string,
): Set<string> {
  const ledger = getLedger(listener);
  const collect = (
    entries: Iterable<[string, AcceptedInputDispositionEntry]>,
  ) =>
    new Set(
      [...entries].flatMap(([key, entry]) =>
        entry.disposition === "started" && entry.replayCompleted ? [key] : [],
      ),
    );
  if (!ledger.persistentPath) return collect(ledger.entries.entries());
  return durableTransaction(
    ledger,
    (store) => {
      syncMemoryFromDurable(ledger, store);
      return { result: collect(Object.entries(store.entries)), changed: false };
    },
    scope,
  );
}

export const __inputDispositionTestUtils = {
  acquireLock,
  currentProcessOwner,
};
