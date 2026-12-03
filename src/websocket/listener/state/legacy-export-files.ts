import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateDurableStore } from "@/websocket/listener/input-disposition-schema";
import { recoverySidecarName } from "@/websocket/listener/recovery-lineage-sidecar";
import { InputJournalCodec } from "@/websocket/listener/state/input-journal-codec";
import { journalTurns } from "@/websocket/listener/state/journal-turn-store";
import {
  type LegacyStore,
  legacyStores,
} from "@/websocket/listener/state/legacy-fences";
import {
  decodeLegacySidecar,
  decodeLegacyTerminals,
  decodeLegacyTurn,
} from "@/websocket/listener/state/legacy-record-codec";
import {
  encodeTurnFinishedScope,
  interruptedTurnName,
} from "@/websocket/listener/state/legacy-turn-files";
import {
  type ListenerNamespace,
  removeEntry,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  digest,
  durableDirectory,
} from "@/websocket/listener/state/state-files";
import { parseJournalTurnScope } from "@/websocket/listener/state/turn-scope";

type FileHashes = Record<string, string>;
export type ExportProof = {
  generation: number;
  cut: number;
  files: Record<LegacyStore, FileHashes>;
};
export function exportPath(
  ns: ListenerNamespace,
  store: LegacyStore,
  gen: number,
) {
  return `${ns[store]}.exporting-${gen}`;
}
function validate(store: LegacyStore, name: string, raw: unknown) {
  if (store === "ledger") return validateDurableStore(raw);
  if (store === "terminals") return decodeLegacyTerminals(name, raw);
  return name.endsWith(".json")
    ? decodeLegacyTurn(name, raw)
    : decodeLegacySidecar(name, raw);
}

export async function verifyExportStore(
  path: string,
  store: LegacyStore,
  hashes: FileHashes,
) {
  const names = store === "ledger" ? ["ledger"] : await readdir(path);
  if (!isDeepStrictEqual(names.sort(), Object.keys(hashes).sort()))
    throw new Error("Exported file count mismatch");
  for (const name of names) {
    const bytes = await readFile(store === "ledger" ? path : join(path, name));
    if (digest(bytes) !== hashes[name])
      throw new Error("Exported file checksum mismatch");
    validate(store, name, JSON.parse(bytes.toString()));
  }
}

export async function stageLegacyExport(
  ns: ListenerNamespace,
  state: ListenerStateStore,
  generation: number,
): Promise<ExportProof> {
  if (!state.quarantinedRows().next().done)
    throw new Error("Cannot export damaged journal attachments");
  const cut = state.revision;
  await state.durable({ epoch: state.lease.owner.epoch, lsn: cut });
  const files: ExportProof["files"] = { ledger: {}, turns: {}, terminals: {} };
  for (const store of legacyStores) {
    const path = exportPath(ns, store, generation);
    await removeEntry(path, true);
    if (store !== "ledger") await durableDirectory(path);
  }
  async function put(store: LegacyStore, name: string, row: unknown) {
    if (Object.hasOwn(files[store], name))
      throw new Error("Conflicting legacy export filenames");
    const dir = exportPath(ns, store, generation);
    const path = store === "ledger" ? dir : join(dir, name);
    await writeDurableJson(path, row);
    const bytes = await readFile(path);
    const recovered = validate(store, name, JSON.parse(bytes.toString()));
    if (!isDeepStrictEqual(row, recovered))
      throw new Error("Legacy export round trip failed");
    files[store][name] = digest(bytes);
  }
  const codec = new InputJournalCodec(state.values);
  await put("ledger", "ledger", await codec.decode(state));
  const turns = journalTurns(state);
  for (const table of ["turns", "lineages", "terminals"] as const) {
    const scopes = new Set(Array.from(state.rows(table), (row) => row.scope));
    for (const scope of scopes) {
      await turns.materialize(scope);
      if (table === "turns") {
        const { records, unreadableScopes } = turns.mains(scope);
        if (unreadableScopes.length || records.length !== 1)
          throw new Error("Unreadable journal turn");
        for (const record of records)
          await put(
            "turns",
            interruptedTurnName(record.agentId, record.conversationId),
            record,
          );
      } else if (table === "lineages") {
        for (const sidecar of turns.sidecars(scope))
          await put(
            "turns",
            recoverySidecarName(
              sidecar.agentId,
              sidecar.conversationId,
              sidecar.lineageId,
            ),
            sidecar,
          );
      } else {
        const owner = parseJournalTurnScope(scope);
        if (!owner) throw new Error("Invalid journal terminal scope");
        const record = turns.terminals
          .reader(owner.agentId, owner.conversationId)
          .get();
        if (!record) throw new Error("Missing journal terminals");
        await put(
          "terminals",
          encodeTurnFinishedScope(owner.agentId, owner.conversationId) +
            ".json",
          record,
        );
      }
    }
  }
  for (const store of legacyStores)
    await verifyExportStore(
      exportPath(ns, store, generation),
      store,
      files[store],
    );
  if (state.revision !== cut) throw new Error("Listener export cut changed");
  return { generation, cut, files };
}
