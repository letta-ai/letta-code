import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import {
  type DurableStore,
  dispositionKey,
  validateDurableStore,
} from "@/websocket/listener/input-disposition-schema";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import { recoverySidecarName } from "@/websocket/listener/recovery-lineage-sidecar";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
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
  moveEntry,
  pathInfo,
  removeEntry,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import type { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { unsentPredecessor } from "@/websocket/listener/state/pending-turn-send";
import {
  digest,
  durableDirectory,
  installExclusive,
  optionalBytes,
} from "@/websocket/listener/state/state-files";
import { parseJournalTurnScope } from "@/websocket/listener/state/turn-scope";
import type { PersistedTurnFinishedRecord } from "./turn-rows";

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
    await verifyFile(
      store === "ledger" ? path : join(path, name),
      store,
      name,
      hashes[name],
    );
  }
}

async function verifyFile(
  path: string,
  store: LegacyStore,
  name: string,
  hash: string | undefined,
) {
  const bytes = await readFile(path);
  if (digest(bytes) !== hash)
    throw new Error("Exported file checksum mismatch");
  const raw: unknown = JSON.parse(bytes.toString());
  validate(store, name, raw);
  return raw;
}

function mergeTerminals(
  staged: PersistedTurnFinishedRecord,
  live: PersistedTurnFinishedRecord,
  seenLive: ReadonlySet<string>,
) {
  const terminals = new Map(live.terminals.map((row) => [row.id, row]));
  if (terminals.size !== live.terminals.length)
    throw new Error("Duplicate live terminal ID during listener export");
  for (const row of staged.terminals) {
    const current = terminals.get(row.id);
    if (!current) {
      if (!seenLive.has(row.id)) terminals.set(row.id, row);
      continue;
    }
    const { acknowledgedConsumerIds, claim: _claim, ...original } = row;
    const {
      acknowledgedConsumerIds: liveAcks,
      claim: _liveClaim,
      ...published
    } = current;
    if (!isDeepStrictEqual(original, published))
      throw new Error("Conflicting terminal records during listener export");
    current.acknowledgedConsumerIds = [
      ...new Set([...liveAcks, ...acknowledgedConsumerIds]),
    ];
    if (
      current.requiredConsumerIds.length &&
      current.requiredConsumerIds.every((id) =>
        current.acknowledgedConsumerIds.includes(id),
      )
    )
      terminals.delete(row.id);
  }
  const identities = new Set<string>();
  for (const row of terminals.values()) {
    const identity = JSON.stringify(
      row.owner.terminalIdentity === undefined
        ? ["turn", row.message.turn_id]
        : ["owner", row.owner.terminalIdentity],
    );
    if (identities.has(identity))
      throw new Error("Conflicting terminal identities during listener export");
    identities.add(identity);
  }
  return {
    ...live,
    terminals: [...terminals.values()].sort(
      (a, b) => a.createdAt - b.createdAt,
    ),
  };
}

async function installReleasedTerminals(
  source: string,
  destination: string,
  originals: string,
  name: string,
  hash: string | undefined,
) {
  const original = join(originals, name);
  const historyPath = join(originals, "live", name);
  const history = await optionalBytes(historyPath);
  const liveBytes = await optionalBytes(destination);
  const backedUp = await pathInfo(original);
  const staged = decodeLegacyTerminals(
    name,
    await verifyFile(backedUp ? original : source, "terminals", name, hash),
  );
  if (liveBytes || history || backedUp) {
    const live = liveBytes
      ? decodeLegacyTerminals(name, JSON.parse(liveBytes.toString()))
      : { ...staged, terminals: [] };
    const ids: unknown = history ? JSON.parse(history.toString()) : [];
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      throw new Error("Invalid terminal collision history");
    const seenLive = new Set<string>(ids);
    const liveIds = new Set(live.terminals.map((row) => row.id));
    if (
      backedUp &&
      !history &&
      staged.terminals.some((row) => !liveIds.has(row.id))
    )
      throw new Error("Missing live IDs for an interrupted terminal export");
    for (const row of staged.terminals)
      if (liveIds.has(row.id)) seenLive.add(row.id);
    if (!history || seenLive.size !== ids.length) {
      await durableDirectory(join(originals, "live"));
      await writeDurableJson(historyPath, [...seenLive]);
    }
    await installExclusive(source, original);
    const merged = mergeTerminals(staged, live, seenLive);
    if (!merged.terminals.length) {
      if (liveBytes) await removeEntry(destination);
      await removeEntry(source);
      return;
    }
    const pending = join(originals, "merged");
    await writeDurableJson(pending, merged);
    await moveEntry(pending, source);
  }
  await moveEntry(source, destination);
}

export async function mergeReleasedDirectory(
  temp: string,
  target: string,
  store: "turns" | "terminals",
  hashes: FileHashes,
) {
  for (const name of await readdir(temp)) {
    if (!Object.hasOwn(hashes, name))
      throw new Error("Unexpected legacy export file");
    const source = join(temp, name),
      destination = join(target, name);
    const lock = name.replace(/(\.json)\.recovery-[0-9a-f]{24}$/, "$1");
    const release = await acquireDurableFileLock(join(target, lock));
    try {
      if (store === "terminals") {
        await installReleasedTerminals(
          source,
          destination,
          `${temp}.originals`,
          name,
          hashes[name],
        );
      } else {
        await verifyFile(source, store, name, hashes[name]);
        if (await pathInfo(destination)) await removeEntry(source);
        else await moveEntry(source, destination);
      }
    } finally {
      await release();
    }
  }
  if (store === "terminals" && (await pathInfo(`${temp}.originals`)))
    await removeEntry(`${temp}.originals`, true);
  await removeEntry(temp, true);
}

function exportableTurn(record: InterruptedTurnRecord, ledger: DurableStore) {
  const pending = record.pendingSend;
  const scope = getConversationRuntimeKey(
    record.agentId,
    record.conversationId,
  );
  if (!pending) {
    if (
      record.runId ||
      !record.firstSendOtids?.length ||
      !record.durableInputIdentities?.some((id) => {
        const entry = ledger.entries[dispositionKey(scope, id)];
        return (
          entry?.disposition === "started" &&
          entry.queuedInput &&
          !entry.replayCompleted &&
          !entry.preparedTerminal
        );
      })
    )
      return record;
  } else if (pending.phase === "prepared") {
    const predecessor = unsentPredecessor(record);
    for (const id of pending.identities) {
      const entry = ledger.entries[dispositionKey(scope, id)];
      if (
        !entry?.queuedInput ||
        entry.preparedTerminal ||
        entry.replayCompleted
      )
        throw new Error(
          "Pending input cannot be replayed by the legacy listener",
        );
      entry.disposition = "queued";
    }
    return predecessor
      ? (JSON.parse(JSON.stringify(predecessor)) as InterruptedTurnRecord)
      : null;
  }
  throw new Error(
    "Recover the pending backend send before exporting listener state",
  );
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
  const ledger = await codec.decode(state);
  const turns = journalTurns(state);
  for (const table of ["turns", "lineages", "terminals"] as const) {
    const scopes = new Set(Array.from(state.rows(table), (row) => row.scope));
    for (const scope of scopes) {
      await turns.materialize(scope);
      if (table === "turns") {
        const { records, unreadableScopes } = turns.mains(scope);
        if (unreadableScopes.length || records.length !== 1)
          throw new Error("Unreadable journal turn");
        for (const header of records) {
          const record = exportableTurn(header, ledger);
          if (!record) continue;
          await put(
            "turns",
            interruptedTurnName(record.agentId, record.conversationId),
            record,
          );
        }
      } else if (table === "lineages") {
        for (const sidecar of turns.sidecars(scope)) {
          if (sidecar.pendingSend)
            throw new Error(
              "Recover the pending lineage send before exporting listener state",
            );
          await put(
            "turns",
            recoverySidecarName(
              sidecar.agentId,
              sidecar.conversationId,
              sidecar.lineageId,
            ),
            sidecar,
          );
        }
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
  await put("ledger", "ledger", ledger);
  for (const store of legacyStores)
    await verifyExportStore(
      exportPath(ns, store, generation),
      store,
      files[store],
    );
  if (state.revision !== cut) throw new Error("Listener export cut changed");
  return { generation, cut, files };
}
