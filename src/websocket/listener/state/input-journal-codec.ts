import {
  type DurableStore,
  emptyDurableStore,
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
  validateDurableStore,
} from "@/websocket/listener/input-disposition-schema";
import {
  INLINE_BYTES,
  isAttachment,
  type JournalValues,
  type StateOp,
  type StateValue,
} from "@/websocket/listener/state/journal-values";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import type {
  AcceptedInputDispositionEntry,
  DurableQueuedInput,
} from "@/websocket/listener/types";

type Body = { value: StateValue; size: number };
type Metadata = {
  entry: Omit<AcceptedInputDispositionEntry, "queuedInput">;
  consumers?: readonly string[];
  body?: true;
};
export const GENERATION_KEY = "generation";

function verifyInputCounts(data: DurableStore): void {
  const counts = new Map<string, number>();
  let total = 0;
  function check(
    row: { generation: number; runtimeKey: string },
    counted: boolean,
  ) {
    if (row.generation < 0 || row.generation > data.nextGeneration)
      throw new Error("Invalid input generation high-water mark");
    if (!counted) return;
    const next = (counts.get(row.runtimeKey) ?? 0) + 1;
    if (
      next > MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE ||
      ++total > MAX_ACCEPTED_INPUT_DISPOSITIONS
    )
      throw new Error("Input import exceeds its capacity");
    counts.set(row.runtimeKey, next);
  }
  for (const row of Object.values(data.entries))
    check(row, !row.legacyAuthorityQuarantine);
  for (const row of Object.values(data.reservations)) check(row, true);
}

function immutableBody(payload: DurableQueuedInput) {
  return {
    ...payload,
    incoming: { ...payload.incoming, terminalConsumerIds: undefined },
  };
}

function bodySize(
  base: number,
  consumers: readonly string[] | undefined,
): number {
  return (
    base +
    (consumers === undefined
      ? 0
      : Buffer.byteLength(
          `,"terminalConsumerIds":${JSON.stringify(consumers)}`,
        ))
  );
}

export class InputJournalCodec {
  readonly quarantine = new Map<
    string,
    { scope: string; bytes: number; entry?: AcceptedInputDispositionEntry }
  >();
  private bodies = new WeakMap<DurableQueuedInput, Body>();
  constructor(private values: JournalValues) {}

  async prepare(
    payload: DurableQueuedInput,
    retain = false,
  ): Promise<StateValue> {
    const overhead = bodySize(0, payload.incoming.terminalConsumerIds);
    const value = await this.values.prepareJson(
      immutableBody(payload),
      MAX_DURABLE_QUEUED_INPUT_BYTES - overhead,
      retain,
    );
    const size =
      typeof value === "string" ? Buffer.byteLength(value) : value.bytes;
    this.bodies.set(payload, { value, size });
    return value;
  }

  draft(entry: AcceptedInputDispositionEntry): AcceptedInputDispositionEntry {
    const { queuedInput, ...metadata } = entry;
    const result: AcceptedInputDispositionEntry = structuredClone(metadata);
    if (queuedInput) {
      const payload = {
        ...queuedInput,
        incoming: {
          ...queuedInput.incoming,
          ...(queuedInput.incoming.terminalConsumerIds
            ? {
                terminalConsumerIds:
                  queuedInput.incoming.terminalConsumerIds.slice(),
              }
            : {}),
        },
      };
      const body = this.bodies.get(queuedInput);
      if (body) this.bodies.set(payload, body);
      result.queuedInput = payload;
    }
    return result;
  }

  encode(
    entry: AcceptedInputDispositionEntry,
    key: string,
  ): { ops: StateOp[]; bytes: number } {
    const { queuedInput, ...rest } = entry;
    const metadata: Metadata = { entry: rest };
    let payload: StateValue | null = null;
    let bytes = Buffer.byteLength(JSON.stringify(rest));
    if (queuedInput) {
      let body = this.bodies.get(queuedInput);
      if (!body) {
        const json = JSON.stringify(immutableBody(queuedInput));
        const size = Buffer.byteLength(json);
        if (size > INLINE_BYTES)
          throw new Error("Large input has not been staged");
        body = { value: json, size };
        this.bodies.set(queuedInput, body);
      }
      const total = bodySize(
        body.size,
        queuedInput.incoming.terminalConsumerIds,
      );
      if (total > MAX_DURABLE_QUEUED_INPUT_BYTES)
        throw new Error("Queued input exceeds its durable size limit");
      metadata.body = true;
      metadata.consumers = queuedInput.incoming.terminalConsumerIds;
      bytes += Buffer.byteLength(',"queuedInput":') + total;
      payload = body.value;
    }
    return {
      bytes,
      ops: [
        {
          table: "inputs",
          key,
          scope: entry.runtimeKey,
          value: JSON.stringify(metadata),
        },
        { table: "payloads", key, scope: entry.runtimeKey, value: payload },
      ],
    };
  }

  async collectQuarantine(store: ListenerStateStore): Promise<void> {
    const damaged = new Map<
      string,
      { scope: string; inputs?: number; payloads?: number }
    >();
    for (const row of store.quarantinedRows()) {
      if (
        (row.table !== "inputs" && row.table !== "payloads") ||
        !isAttachment(row.value)
      )
        continue;
      const pair = damaged.get(row.key) ?? { scope: row.scope };
      pair[row.table] = row.value.bytes;
      damaged.set(row.key, pair);
    }
    for (const [key, pair] of damaged) {
      const metadata = store.read("inputs", key)?.value;
      const payload = store.read("payloads", key)?.value;
      let bytes: number;
      let entry: AcceptedInputDispositionEntry | undefined;
      if (metadata != null) {
        const meta = JSON.parse(await this.values.read(metadata)) as Metadata;
        entry = meta.entry;
        bytes =
          Buffer.byteLength(JSON.stringify(meta.entry)) +
          Buffer.byteLength(',"queuedInput":') +
          bodySize(pair.payloads ?? 0, meta.consumers);
      } else {
        const bodyBytes = isAttachment(payload)
          ? payload.bytes
          : (pair.payloads ?? Buffer.byteLength(payload ?? ""));
        const headerBytes =
          (pair.inputs ?? 0) - Buffer.byteLength('{"entry":}');
        bytes = headerBytes;
        if (bodyBytes) {
          bytes +=
            bodyBytes +
            Buffer.byteLength(',"queuedInput":') -
            Buffer.byteLength(',"body":true') +
            Buffer.byteLength('"terminalConsumerIds"') -
            Buffer.byteLength('"consumers"');
        }
      }
      this.quarantine.set(key, { scope: pair.scope, bytes, entry });
    }
  }

  async decode(
    store: Pick<ListenerStateStore, "read" | "rows">,
  ): Promise<DurableStore> {
    const result = emptyDurableStore();
    const generation = store.read("counter", GENERATION_KEY)?.value;
    if (generation !== undefined) result.nextGeneration = Number(generation);
    for (const row of store.rows("inputs")) {
      if (this.quarantine.has(row.key)) continue;
      if (row.value === null) throw new Error("Empty input row");
      const meta = JSON.parse(await this.values.read(row.value)) as Metadata;
      const entry: AcceptedInputDispositionEntry = meta.entry;
      const payload = store.read("payloads", row.key);
      if (
        row.scope !== entry.runtimeKey ||
        (payload && payload.scope !== row.scope)
      )
        throw new Error("Input journal scope mismatch");
      const ref = payload?.value;
      if (meta.body) {
        if (ref == null) throw new Error("Missing queued input attachment");
        const text = await this.values.read(ref);
        const body = JSON.parse(text) as DurableQueuedInput;
        if (meta.consumers !== undefined)
          body.incoming.terminalConsumerIds = meta.consumers;
        this.bodies.set(body, { value: ref, size: Buffer.byteLength(text) });
        entry.queuedInput = body;
      } else if (ref != null)
        throw new Error("Unexpected queued input attachment");
      result.entries[row.key] = entry;
    }
    for (const row of store.rows("payloads"))
      if (
        !this.quarantine.has(row.key) &&
        !result.entries[row.key]?.queuedInput
      )
        throw new Error("Orphan queued input attachment");
    for (const row of store.rows("reservations")) {
      if (typeof row.value !== "string")
        throw new Error("Invalid input reservation");
      const reservation = JSON.parse(row.value);
      if (reservation.runtimeKey !== row.scope)
        throw new Error("Input reservation scope mismatch");
      result.reservations[row.key] = reservation;
    }
    verifyInputCounts(result);
    return validateDurableStore(result);
  }

  async import(data: DurableStore): Promise<StateOp[]> {
    const store = validateDurableStore(data);
    verifyInputCounts(store);
    if (
      Buffer.byteLength(JSON.stringify(store)) >
      MAX_INPUT_DISPOSITION_STORE_BYTES
    )
      throw new Error("Input import exceeds its size limit");
    const rows: StateOp[] = [
      {
        table: "counter",
        key: GENERATION_KEY,
        scope: "",
        value: String(store.nextGeneration),
      },
    ];
    for (const [key, entry] of Object.entries(store.entries)) {
      if (entry.queuedInput) await this.prepare(entry.queuedInput);
      for (const op of this.encode(entry, key).ops)
        if (op.value !== null) {
          const value =
            typeof op.value === "string"
              ? await this.values.prepare(op.value)
              : op.value;
          rows.push({ ...op, value });
        }
    }
    for (const [key, reservation] of Object.entries(store.reservations)) {
      rows.push({
        table: "reservations",
        key,
        scope: reservation.runtimeKey,
        value: JSON.stringify(reservation),
      });
    }
    return rows;
  }
}
