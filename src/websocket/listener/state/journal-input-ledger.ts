import { isDeepStrictEqual } from "node:util";
import {
  type DurableReservation,
  type DurableStore,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
} from "@/websocket/listener/input-disposition-schema";
import {
  GENERATION_KEY,
  InputJournalCodec,
} from "@/websocket/listener/state/input-journal-codec";
import { InputTransaction } from "@/websocket/listener/state/input-transaction";
import { copyInputJson } from "@/websocket/listener/state/journal-json";
import type {
  StateOp,
  StateValue,
} from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type { JournalCompanion } from "@/websocket/listener/state/turn-input-header";
import type {
  AcceptedInputDispositionEntry,
  AcceptedInputDispositionLedger,
  DurablePreparedInputTerminal,
  DurableQueuedInput,
} from "@/websocket/listener/types";

function memberBytes(key: string, bytes: number): number {
  return Buffer.byteLength(JSON.stringify(key)) + 1 + bytes;
}
function emptyBytes(generation: number): number {
  return Buffer.byteLength(
    JSON.stringify({
      version: 4,
      nextGeneration: generation,
      entries: {},
      reservations: {},
    }),
  );
}

export class InputJournalByteCapacityError extends Error {}

export class JournalInputLedger {
  private reservations = new Map<string, DurableReservation>();
  private counts = new Map<string, number>();
  private sizes = new Map<string, number>();
  private memberTotal = 0;
  private counted = 0;
  private prepared = new Map<
    string,
    { scope: DurablePreparedInputTerminal["scope"]; count: number }
  >();
  get preparedScopes() {
    return Array.from(this.prepared.values(), (entry) => entry.scope);
  }
  needsPromotion(scope: string) {
    return this.prepared.has(scope);
  }
  private expiry = new Map<string, number>();
  private foreignAliasCounts = new Map<string, number>();
  private inTransaction = false;
  private generation: number;
  private constructor(
    readonly store: ListenerStateStore,
    private ledger: AcceptedInputDispositionLedger,
    private codec: InputJournalCodec,
    data: DurableStore,
  ) {
    this.generation = data.nextGeneration;
    ledger.entries.clear();
    ledger.nextGeneration = data.nextGeneration;
    for (const [key, entry] of Object.entries(data.entries)) {
      const bytes = memberBytes(key, codec.encode(entry, key).bytes);
      this.sizes.set(key, bytes);
      this.memberTotal += bytes;
      this.updateEntry(key, entry);
    }
    for (const [key, row] of Object.entries(data.reservations)) {
      this.reservations.set(key, row);
      this.memberTotal += memberBytes(
        key,
        Buffer.byteLength(JSON.stringify(row)),
      );
      this.adjust(row.runtimeKey, 1);
    }
    this.checkLimits(this.counted, this.logicalBytes(), this.counts);
    for (const [key, row] of codec.quarantine) {
      this.memberTotal += memberBytes(key, row.bytes);
      if (row.entry) this.updateForeignAliases(row.entry, 1);
      if (!row.entry?.legacyAuthorityQuarantine) this.adjust(row.scope, 1);
    }
  }
  static async attach(
    store: ListenerStateStore,
    ledger: AcceptedInputDispositionLedger,
  ): Promise<JournalInputLedger> {
    const codec = new InputJournalCodec(store.values);
    await codec.collectQuarantine(store);
    const data = await codec.decode(store);
    const journal = new JournalInputLedger(store, ledger, codec, data);
    ledger.journal = journal;
    return journal;
  }

  get owner() {
    const { token, pid, started } = this.store.lease.owner;
    return { token, pid, processStart: started };
  }
  async stageInputs(
    payloads: readonly DurableQueuedInput[],
  ): Promise<Disposable> {
    const held: StateValue[] = [];
    const release = () => {
      for (const value of held.splice(0)) this.store.releaseStaged(value);
    };
    try {
      for (const payload of payloads)
        held.push(
          await this.store.retryOnFull(() => this.codec.prepare(payload, true)),
        );
      return { [Symbol.dispose]: release };
    } catch (error) {
      release();
      throw error;
    }
  }
  get atServerLimit(): boolean {
    return this.counted >= MAX_ACCEPTED_INPUT_DISPOSITIONS;
  }

  canReserve(scope: string, key: string, replacing = false): boolean {
    if (this.codec.quarantine.has(key)) return false;
    if (replacing) return true;
    return (
      !this.atServerLimit &&
      (this.counts.get(scope) ?? 0) < MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE
    );
  }

  private adjust(scope: string, delta: number): void {
    const count = (this.counts.get(scope) ?? 0) + delta;
    if (count) this.counts.set(scope, count);
    else this.counts.delete(scope);
    this.counted += delta;
  }
  private updateForeignAliases(
    entry: AcceptedInputDispositionEntry,
    delta: number,
  ): void {
    const aliases = entry.preparedTerminal?.inputDispositionKeys;
    if (!aliases?.length) return;
    const prefix = `[${JSON.stringify(entry.runtimeKey)},`;
    for (const alias of aliases) {
      if (alias.startsWith(prefix)) continue;
      const count = (this.foreignAliasCounts.get(alias) ?? 0) + delta;
      if (count) this.foreignAliasCounts.set(alias, count);
      else this.foreignAliasCounts.delete(alias);
    }
  }

  private updateEntry(key: string, next?: AcceptedInputDispositionEntry): void {
    const old = this.ledger.entries.get(key);
    if (old?.preparedTerminal) {
      const entry = this.prepared.get(old.runtimeKey);
      if (entry && --entry.count === 0) this.prepared.delete(old.runtimeKey);
    }
    if (next?.preparedTerminal) {
      const entry = this.prepared.get(next.runtimeKey) ?? {
        scope: next.preparedTerminal.scope,
        count: 0,
      };
      entry.count++;
      this.prepared.set(next.runtimeKey, entry);
    }
    if (old) {
      this.updateForeignAliases(old, -1);
      if (!old.legacyAuthorityQuarantine) this.adjust(old.runtimeKey, -1);
    }
    if (next) {
      this.updateForeignAliases(next, 1);
      this.ledger.entries.set(key, next);
      if (!next.legacyAuthorityQuarantine) this.adjust(next.runtimeKey, 1);
      this.expiry.set(
        next.runtimeKey,
        Math.min(this.expiry.get(next.runtimeKey) ?? Infinity, next.expiresAt),
      );
    } else this.ledger.entries.delete(key);
  }
  private logicalBytes(
    generation = this.generation,
    total = this.memberTotal,
    entries = this.ledger.entries.size,
    reservations = this.reservations.size,
  ): number {
    return (
      emptyBytes(generation) +
      total +
      Math.max(0, entries + this.codec.quarantine.size - 1) +
      Math.max(0, reservations - 1)
    );
  }
  private checkLimits(
    count: number,
    bytes: number,
    counts: ReadonlyMap<string, number>,
    allowExistingExcess = false,
  ): void {
    const priorBytes = allowExistingExcess ? this.logicalBytes() : 0;
    if (bytes > Math.max(MAX_INPUT_DISPOSITION_STORE_BYTES, priorBytes))
      throw new InputJournalByteCapacityError(
        "Input journal exceeds its byte capacity",
      );
    if (
      count >
        Math.max(
          MAX_ACCEPTED_INPUT_DISPOSITIONS,
          allowExistingExcess ? this.counted : 0,
        ) ||
      [...counts].some(
        ([scope, n]) =>
          n >
          Math.max(
            MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
            allowExistingExcess ? (this.counts.get(scope) ?? 0) : 0,
          ),
      )
    )
      throw new Error("Input journal exceeds its capacity");
  }

  private *keys(table: string, scope: string): IterableIterator<string> {
    for (const row of this.store.scope(table, scope)) yield row.key;
  }

  private transaction<T>(
    scope: string | undefined,
    fn: (data: DurableStore) => { result: T; changed: boolean },
    companion?: JournalCompanion,
  ): T {
    const expected = this.store.revision;
    const entries = new InputTransaction(
      this.ledger.entries,
      (e) => this.codec.draft(e),
      scope === undefined ? undefined : () => this.keys("inputs", scope),
    );
    const reservations = new InputTransaction(
      this.reservations,
      (r) => ({ ...r }),
      scope === undefined ? undefined : () => this.keys("reservations", scope),
    );
    const data: DurableStore = {
      version: 4,
      nextGeneration: this.generation,
      entries: entries.record,
      reservations: reservations.record,
    };
    const { result, changed } = fn(data);
    const extra = result === false ? undefined : companion;
    if (changed || extra?.ops.length)
      this.commit(expected, data.nextGeneration, entries, reservations, extra);
    return result;
  }

  transact<T>(
    fn: (data: DurableStore) => { result: T; changed: boolean },
    prune: (
      data: DurableStore,
      now: number,
      foreignAliases: ReadonlyMap<string, number>,
    ) => boolean,
    scope?: string,
    companion?: JournalCompanion,
  ): T {
    this.store.assertReadable();
    if (this.inTransaction) throw new Error("Nested input journal mutation");
    this.inTransaction = true;
    try {
      const now = Date.now();
      const dueScopes = scope === undefined ? [...this.expiry.keys()] : [scope];
      for (const key of dueScopes) {
        if ((this.expiry.get(key) ?? Infinity) > now) continue;
        this.transaction(key, (data) => ({
          result: undefined,
          changed: prune(data, now, this.foreignAliasCounts),
        }));
        let next = Infinity;
        for (const id of this.keys("inputs", key))
          next = Math.min(
            next,
            this.ledger.entries.get(id)?.expiresAt ?? Infinity,
          );
        if (Number.isFinite(next)) this.expiry.set(key, next);
        else this.expiry.delete(key);
      }
      return this.transaction(scope, fn, companion);
    } finally {
      this.inTransaction = false;
    }
  }

  private commit(
    expected: number,
    generation: number,
    entries: InputTransaction<AcceptedInputDispositionEntry>,
    reservations: InputTransaction<DurableReservation>,
    companion?: JournalCompanion,
  ): void {
    const ops: StateOp[] = [...(companion?.ops ?? [])];
    const entriesChanged = [...entries.changes()],
      reservationsChanged = [...reservations.changes()];
    let memberTotal = this.memberTotal,
      entryCount = this.ledger.entries.size,
      reservationCount = this.reservations.size,
      delta = 0;
    const counts = new Map<string, number>(),
      sizes = new Map<string, number>();
    const charge = (scope: string, d: number) => {
      counts.set(scope, (counts.get(scope) ?? this.counts.get(scope) ?? 0) + d);
      delta += d;
    };
    for (const [key, row] of entriesChanged) {
      if (this.codec.quarantine.has(key))
        throw new Error("Quarantined input identity");
      const prior = this.ledger.entries.get(key);
      if (prior) {
        entryCount--;
        memberTotal -= this.sizes.get(key) ?? 0;
        if (!prior.legacyAuthorityQuarantine) charge(prior.runtimeKey, -1);
      }
      if (row) {
        const encoded = this.codec.encode(row, key);
        const size = memberBytes(key, encoded.bytes);
        entryCount++;
        memberTotal += size;
        sizes.set(key, size);
        if (!row.legacyAuthorityQuarantine) charge(row.runtimeKey, 1);
        for (const op of encoded.ops) {
          if (
            !isDeepStrictEqual(
              this.store.read(op.table, key)?.value ?? null,
              op.value,
            )
          )
            ops.push(op);
        }
      } else if (prior) {
        ops.push({
          table: "inputs",
          key,
          scope: prior.runtimeKey,
          value: null,
        });
        if (prior.queuedInput)
          ops.push({
            table: "payloads",
            key,
            scope: prior.runtimeKey,
            value: null,
          });
      }
    }
    for (const [key, row] of reservationsChanged) {
      if (this.codec.quarantine.has(key))
        throw new Error("Quarantined input identity");
      const prior = this.reservations.get(key);
      if (prior) {
        reservationCount--;
        memberTotal -= memberBytes(
          key,
          Buffer.byteLength(JSON.stringify(prior)),
        );
        charge(prior.runtimeKey, -1);
      }
      const json = row ? JSON.stringify(row) : null;
      if (row && json) {
        reservationCount++;
        memberTotal += memberBytes(key, Buffer.byteLength(json));
        charge(row.runtimeKey, 1);
      }
      const owner = row ?? prior;
      if (!owner) throw new Error("Missing reservation owner");
      ops.push({
        table: "reservations",
        key,
        scope: owner.runtimeKey,
        value: json,
      });
    }
    if (generation < this.generation || !Number.isSafeInteger(generation))
      throw new Error("Invalid input generation");
    if (generation !== this.generation)
      ops.push({
        table: "counter",
        key: GENERATION_KEY,
        scope: "",
        value: String(generation),
      });
    this.checkLimits(
      this.counted + delta,
      this.logicalBytes(generation, memberTotal, entryCount, reservationCount),
      counts,
      this.codec.quarantine.size > 0,
    );
    if (ops.length) this.store.apply(expected, ops);
    companion?.installed?.();
    this.memberTotal = memberTotal;
    this.generation = this.ledger.nextGeneration = generation;
    for (const [key, row] of entriesChanged) {
      const size = sizes.get(key);
      if (size !== undefined) this.sizes.set(key, size);
      else this.sizes.delete(key);
      this.updateEntry(key, row);
    }
    for (const [key, row] of reservationsChanged) {
      const old = this.reservations.get(key);
      if (old) this.adjust(old.runtimeKey, -1);
      if (row) {
        this.reservations.set(key, row);
        this.adjust(row.runtimeKey, 1);
      } else this.reservations.delete(key);
    }
  }

  ownsQueuedInputs(claims: ReadonlyMap<string, number | undefined>): boolean {
    for (const [key, generation] of claims) {
      const entry = this.ledger.entries.get(key);
      if (
        entry?.generation !== generation ||
        (entry &&
          (entry.disposition !== "started" ||
            entry.preparedTerminal ||
            entry.replayCompleted))
      )
        return false;
    }
    return true;
  }

  returnQueuedInputs(
    scope: string,
    claims: ReadonlyMap<string, number | undefined>,
    companion?: JournalCompanion,
    created?: ReadonlySet<string>,
  ): void {
    this.transaction(
      scope,
      (data) => {
        let changed = false;
        for (const [key, generation] of claims) {
          const entry = data.entries[key];
          if (
            entry &&
            entry.generation === generation &&
            entry.queuedInput &&
            entry.disposition === "started" &&
            !entry.preparedTerminal &&
            !entry.replayCompleted
          ) {
            if (created?.has(key)) delete data.entries[key];
            else entry.disposition = "queued";
            changed = true;
          }
        }
        return { changed, result: undefined };
      },
      companion,
    );
  }

  async retirePriorReservations(): Promise<void> {
    const { token } = this.owner;
    const keys: string[] = [];
    const retire = async (scope: string) => {
      this.transaction(undefined, (data) => {
        for (const key of keys) delete data.reservations[key];
        return { result: undefined, changed: true };
      });
      keys.length = 0;
      await this.store.durable(this.store.scopeTicket(scope));
    };
    let scope = "";
    for (const [key, row] of this.reservations) {
      if (row.token === token) continue;
      scope = row.runtimeKey;
      keys.push(key);
      if (keys.length >= 128) await retire(scope);
    }
    if (keys.length) await retire(scope);
  }

  snapshot(): DurableStore {
    this.store.assertReadable();
    if (this.codec.quarantine.size)
      throw new Error("Cannot export quarantined inputs");
    return copyInputJson({
      version: 4,
      nextGeneration: this.generation,
      entries: Object.fromEntries(this.ledger.entries),
      reservations: Object.fromEntries(this.reservations),
    });
  }
}
