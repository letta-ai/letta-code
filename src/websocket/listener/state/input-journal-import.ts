import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  getDurableProcessStart,
  isSameProcessRunning,
} from "@/utils/process-liveness";
import { pruneExpiredEntries } from "@/websocket/listener/input-disposition-retention";
import {
  MAX_INPUT_DISPOSITION_STORE_BYTES,
  validateDurableStore,
} from "@/websocket/listener/input-disposition-schema";
import { InputJournalCodec } from "@/websocket/listener/state/input-journal-codec";
import type { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import type {
  JournalValues,
  StateOp,
} from "@/websocket/listener/state/journal-values";
import {
  digest,
  publishExclusive,
} from "@/websocket/listener/state/state-files";

export async function importInputLedger(
  path: string,
  values: JournalValues,
  verify?: {
    now: number;
    report: (sha256: string, entries: number, reservations: number) => void;
  },
): Promise<StateOp[]> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > MAX_INPUT_DISPOSITION_STORE_BYTES)
      throw new Error("Input import exceeds its size limit");
    const source = await file.readFile();
    const parsed = validateDurableStore(JSON.parse(source.toString()));
    for (const reservation of Object.values(parsed.reservations)) {
      if (
        await isSameProcessRunning(
          {
            pid: reservation.pid,
            started: reservation.processStart ?? undefined,
          },
          { getProcessStartTime: getDurableProcessStart },
        )
      )
        throw new Error("Input import contains a live reservation");
    }
    if (verify) pruneExpiredEntries(parsed, verify.now);
    const codec = new InputJournalCodec(values);
    const rows = await codec.import(parsed);
    const index = new Map<string, Map<string, StateOp>>();
    for (const row of rows) {
      const table = index.get(row.table) ?? new Map();
      if (table.has(row.key)) throw new Error("Duplicate imported input key");
      table.set(row.key, row);
      index.set(row.table, table);
    }
    const restored = await codec.decode({
      read: (table, key) => index.get(table)?.get(key),
      *rows(table) {
        yield* index.get(table)?.values() ?? [];
      },
    });
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(parsed)), restored))
      throw new Error("Imported ledger does not match its source");

    const check = Buffer.alloc(64 * 1024);
    const hash = createHash("sha256");
    let offset = 0;
    while (offset < source.length) {
      const { bytesRead } = await file.read(
        check,
        0,
        Math.min(check.length, source.length - offset),
        offset,
      );
      if (!bytesRead) throw new Error("Input import changed");
      hash.update(check.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const opened = await file.stat({ bigint: true }),
      named = await stat(path, { bigint: true });
    if (
      opened.dev !== named.dev ||
      opened.ino !== named.ino ||
      opened.size !== BigInt(source.length) ||
      digest(source) !== hash.digest("hex")
    )
      throw new Error("Input import changed");
    verify?.report(
      digest(source),
      Object.keys(restored.entries).length,
      Object.keys(restored.reservations).length,
    );
    return rows;
  } finally {
    await file.close();
  }
}

export async function exportInputLedger(
  journal: JournalInputLedger,
  path: string,
): Promise<void> {
  const snapshot = journal.snapshot();
  const cut = journal.store.revision;
  await journal.store.durable({
    epoch: journal.store.lease.owner.epoch,
    lsn: cut,
  });
  const bytes = Buffer.from(JSON.stringify(validateDurableStore(snapshot)));
  if (!(await publishExclusive(path, bytes)))
    throw new Error("Input export destination exists");
}
