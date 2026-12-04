import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import { isInterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-schema";
import type { InterruptedTurnRecord } from "@/websocket/listener/interrupted-turn-types";
import {
  isRecoverySidecar,
  type RecoveryLineageSidecar,
  recoverySidecarName,
} from "@/websocket/listener/recovery-lineage-sidecar";
import {
  JournalTurnValues,
  type TurnEvidence,
} from "@/websocket/listener/state/journal-turn-values";
import type {
  JournalValues,
  StateOp,
} from "@/websocket/listener/state/journal-values";
import { legacyRecordLock } from "@/websocket/listener/state/legacy-fences";
import {
  decodeTurnFinishedScope,
  interruptedTurnName,
  validateLegacyTerminalRecord,
} from "@/websocket/listener/state/legacy-turn-files";
import { pathInfo } from "@/websocket/listener/state/listener-format";
import { digest } from "@/websocket/listener/state/state-files";
import { journalTurnScope } from "@/websocket/listener/state/turn-scope";
import { isRetainedTerminal } from "@/websocket/listener/turn-finished-rules";

export type ImportReport = {
  counts: {
    inputs: number;
    reservations: number;
    turns: number;
    lineages: number;
    terminals: number;
  };
  sources: Record<string, string>;
};

export function decodeLegacyTurn(name: string, raw: unknown) {
  if (isInterruptedTurnRecord(raw, name, interruptedTurnName)) return raw;
  throw new Error(`Invalid interrupted turn ${name}`);
}
export function decodeLegacySidecar(name: string, raw: unknown) {
  if (
    isRecoverySidecar(raw) &&
    recoverySidecarName(raw.agentId, raw.conversationId, raw.lineageId) === name
  )
    return raw;
  throw new Error(`Invalid recovery sidecar ${name}`);
}
export function decodeLegacyTerminals(name: string, raw: unknown) {
  const scope =
    name.endsWith(".json") && decodeTurnFinishedScope(name.slice(0, -5));
  if (!scope) throw new Error(`Invalid terminal filename ${name}`);
  return validateLegacyTerminalRecord(raw, ...scope);
}

async function recordFiles(dir: string) {
  if (!(await pathInfo(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const lock = legacyRecordLock(entry.name);
    if (lock) {
      const release = await acquireDurableFileLock(join(dir, lock));
      await release();
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".tmp")) continue;
    if (!entry.isFile())
      throw new Error(`Unexpected legacy entry ${entry.name}`);
    files.push(entry.name);
  }
  return files.sort();
}

function evidence(header: InterruptedTurnRecord | RecoveryLineageSidecar) {
  const values: TurnEvidence[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ("tool_call_id" in value && typeof value.tool_call_id === "string")
      values.push(value as TurnEvidence);
    else for (const nested of Object.values(value)) visit(nested);
  }
  visit(header);
  return values;
}

export async function importLegacyRecords(
  turns: string,
  terminals: string,
  values: JournalValues,
  report: ImportReport,
  now: number,
) {
  const rows = new Map<string, StateOp>();
  const id = (table: string, key: string) => JSON.stringify([table, key]);
  function put(row: StateOp) {
    if (rows.has(id(row.table, row.key)))
      throw new Error(`Duplicate imported ${row.table} row`);
    rows.set(id(row.table, row.key), row);
  }
  const codec = new JournalTurnValues({
    values,
    stageJson: async (evidence, cached) => ({
      value: cached ?? (await values.prepareJson(evidence, Infinity)),
      release: () => true,
    }),
    read: (table, key) => rows.get(id(table, key)),
    *rows() {},
  });
  for (const [kind, dir] of [
    ["turns", turns],
    ["terminals", terminals],
  ] as const) {
    const files = await recordFiles(dir);
    for (const name of files) {
      const path = join(dir, name);
      const bytes = await readFile(path);
      const hash = digest(bytes);
      const raw: unknown = JSON.parse(bytes.toString());
      if (kind === "terminals") {
        const record = decodeLegacyTerminals(name, raw);
        const scope = journalTurnScope(record.agentId, record.conversationId);
        for (const terminal of record.terminals) {
          if (!isRetainedTerminal(terminal, now)) continue;
          const value = JSON.stringify(terminal);
          if (!isDeepStrictEqual(JSON.parse(value), terminal))
            throw new Error("Terminal round trip failed");
          put({
            table: "terminals",
            scope,
            key: JSON.stringify([scope, terminal.id]),
            value,
          });
          report.counts.terminals++;
        }
      } else {
        const main = name.endsWith(".json");
        const header = main
          ? decodeLegacyTurn(name, raw)
          : decodeLegacySidecar(name, raw);
        const scope = journalTurnScope(header.agentId, header.conversationId);
        const sidecar = "lineageId" in header;
        const lineage = sidecar
          ? header.lineageId
          : header.recoveryClaimCompletion?.independentSuccessor
            ? null
            : (header.recoveryClaimCompletion?.lineageId ?? null);
        const results = new Map<string, StateOp>(),
          snapshots = new Map<string, TurnEvidence>();
        using _stage = await codec.stage(evidence(header));
        const value = codec.encode(header, scope, lineage, results, snapshots);
        const table = sidecar ? "lineages" : "turns";
        const row = {
          table,
          scope,
          key: sidecar ? JSON.stringify([scope, lineage]) : scope,
          value,
        };
        for (const result of results.values()) put(result);
        codec.remember(results, snapshots);
        put(row);
        if (!isDeepStrictEqual(codec.decode(row), header))
          throw new Error("Turn evidence round trip failed");
        report.counts[table]++;
      }
      if (digest(await readFile(path)) !== hash)
        throw new Error("Legacy record changed during import");
      report.sources[`${kind}/${name}`] = hash;
    }
    const inventory = (await pathInfo(dir))
      ? (await readdir(dir)).filter(
          (name) =>
            name.endsWith(".json") ||
            /\.json\.recovery-[0-9a-f]{24}$/.test(name),
        )
      : [];
    if (
      inventory.some(
        (name) => !Object.hasOwn(report.sources, `${kind}/${name}`),
      )
    )
      throw new Error("Legacy record missing from import inventory");
    if (!isDeepStrictEqual(await recordFiles(dir), files))
      throw new Error("Legacy record directory changed during import");
  }
  return [...rows.values()];
}
