import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { publishOfflineOriginatorIntents } from "@/agent/mcp-originator-authority";
import { authorityPersistentPathForServer } from "@/agent/mcp-originator-authority-file";
import { orderedCronClaims } from "@/cron/cron-fire";
import { editCronStore } from "@/cron/cron-store";
import {
  appendCronRunLog,
  readCronRunLogEntries,
  resolveCronRunLogPath,
} from "@/cron/run-log";
import { validateDurableStore } from "@/websocket/listener/input-disposition-schema";
import { journalCronLog } from "@/websocket/listener/state/journal-cron";
import { createOriginatorIntentLog } from "@/websocket/listener/state/journal-service-logs";
import {
  type ExportProof,
  exportPath,
  mergeReleasedDirectory,
  stageLegacyExport,
  verifyExportStore,
} from "@/websocket/listener/state/legacy-export-files";
import {
  finishLegacyImport,
  isTombstone,
  type LegacyStore,
  withLedgerLock,
} from "@/websocket/listener/state/legacy-fences";
import {
  type ListenerNamespace,
  moveEntry,
  pathInfo,
  readListenerFormat,
  readTransition,
  removeEntry,
  verifyJournalGeneration,
  withNamespaceLease,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import {
  optionalBytes,
  syncDirectory,
} from "@/websocket/listener/state/state-files";

type ExportPoint =
  | "cut"
  | "verified"
  | LegacyStore
  | "turns-unfenced"
  | "terminals-unfenced"
  | "handoff"
  | "selector"
  | "retired";
type Probe = (point: ExportPoint) => void | Promise<void>;

async function flushServices(
  ns: ListenerNamespace,
  state: ListenerStateStore,
  cronPath: string,
) {
  await publishOfflineOriginatorIntents(
    authorityPersistentPathForServer(ns.serverUrl, ns.root),
    createOriginatorIntentLog(state).authority,
  );
  const log = journalCronLog(state);
  for (const row of orderedCronClaims(await log.claimed()).reverse()) {
    await editCronStore(async (draft) => {
      const task = draft.data.tasks.find((t) => t.id === row.taskId);
      const field =
        row.trigger === "manual"
          ? "last_manual_occurrence_id"
          : "last_occurrence_id";
      if (task && task[field] === row.id) {
        task[field] = row.previousOccurrenceId;
        task.fire_count = Math.max(0, task.fire_count - 1);
        task.last_run_outcome = "skipped";
        if (!task.recurring && task.status === "fired") {
          task.status = "active";
          task.fired_at = null;
        }
        draft.changed = true;
      }
      const path = resolveCronRunLogPath({
        storePath: cronPath,
        jobId: row.taskId,
      });
      const prior = await readCronRunLogEntries(path, { limit: 5000 });
      if (
        !prior.some((x) => x.status === "skipped" && x.queueItemId === row.id)
      ) {
        await appendCronRunLog(path, {
          ts: Date.now(),
          jobId: row.taskId,
          action: "finished",
          status: "skipped",
          outcome: "skipped",
          queueItemId: row.id,
          agentId: row.agentId,
          conversationId: row.conversationId,
          summary: "Pending occurrence skipped during listener state export",
        });
      }
      const handle = await open(path, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirectory(dirname(path));
      await syncDirectory(dirname(dirname(path)));
    }, cronPath);
    await log.drop([row.id]);
  }
}

export async function finishJournalRetirement(
  ns: ListenerNamespace,
  generation: number,
) {
  const target = `${ns.journal}.retired-${generation}`;
  if (await pathInfo(ns.journal)) {
    if (await pathInfo(target))
      throw new Error("Conflicting retired journal generations");
    await moveEntry(ns.journal, target);
  } else if (!(await pathInfo(target)))
    throw new Error("Missing journal retirement evidence");
  await removeEntry(ns.transition);
}

export async function exportLockedNamespace(
  ns: ListenerNamespace,
  cronPath: string,
  step?: Probe,
  leaseWaitMs?: number,
) {
  const selected = await readListenerFormat(ns);
  const tx = await readTransition(ns);
  if (selected.format === "legacy") {
    if (tx?.kind === "export" && selected.generation === tx.generation + 1) {
      await finishJournalRetirement(ns, tx.generation);
      return selected;
    }
    if (!tx && selected.generation > 0) return selected;
    throw new Error("Namespace has no published journal to export");
  }
  const gen = selected.generation;
  if (!Number.isSafeInteger(gen + 1))
    throw new Error("Listener format generation exhausted");
  if (tx && tx.generation !== gen)
    throw new Error("Listener export generation mismatch");
  await verifyJournalGeneration(ns, gen);
  const state = await ListenerStateStore.open({
    configRoot: ns.root,
    serverUrl: ns.serverUrl,
    published: true,
    offline: true,
    leaseWaitMs,
  });
  try {
    if (tx?.kind === "import") await finishLegacyImport(ns, gen);
    const cut = { epoch: state.lease.owner.epoch, lsn: state.revision };
    await state.durable(cut);
    const proofPath = join(ns.journal, "export-proof");
    const existing =
      tx?.kind === "export" ? await optionalBytes(proofPath) : undefined;
    let proof: ExportProof;
    if (existing) {
      proof = JSON.parse(existing.toString());
      if (
        proof.generation !== gen ||
        proof.cut > state.revision ||
        (tx?.cut !== undefined && tx.cut !== proof.cut)
      )
        throw new Error("Invalid listener export cut");
    } else {
      proof = await stageLegacyExport(ns, state, gen);
      await writeDurableJson(proofPath, proof);
    }
    await writeDurableJson(ns.transition, {
      kind: "export",
      generation: gen,
      cut: proof.cut,
    });
    await step?.("cut");
    await flushServices(ns, state, cronPath);
    await step?.("verified");
    await withLedgerLock(ns, async () => {
      const handoff = join(ns.journal, "export-handoff");
      const released =
        (await optionalBytes(handoff))?.toString() === String(proof.cut) &&
        !(await pathInfo(exportPath(ns, "ledger", gen)));
      if (released) {
        const ledger = await optionalBytes(ns.ledger);
        if (
          !ledger ||
          !(await pathInfo(ns.turns))?.isDirectory() ||
          !(await pathInfo(ns.terminals))?.isDirectory()
        )
          throw new Error("Released legacy export is incomplete");
        validateDurableStore(JSON.parse(ledger.toString()));
      } else {
        for (const store of ["turns", "terminals", "ledger"] as const) {
          const path = ns[store],
            temp = exportPath(ns, store, gen);
          const publication = join(ns.journal, `export-release-${store}`);
          const granted =
            store !== "ledger" &&
            (await optionalBytes(publication))?.toString() ===
              String(proof.cut);
          if (granted && (await pathInfo(path))?.isDirectory()) {
            if (await pathInfo(temp))
              await mergeReleasedDirectory(
                temp,
                path,
                store,
                proof.files[store],
              );
            continue;
          }
          if (await pathInfo(temp)) {
            await verifyExportStore(temp, store, proof.files[store]);
            if (await pathInfo(path)) {
              if (!(await isTombstone(path, gen)))
                throw new Error("Legacy export destination is already in use");
              if (store !== "ledger") {
                await writeDurableJson(publication, proof.cut);
                await removeEntry(path);
                await step?.(`${store}-unfenced`);
              }
            }
            if (store === "ledger") {
              await writeDurableJson(handoff, proof.cut);
              await step?.("handoff");
            }
            if (store !== "ledger" && (await pathInfo(path))?.isDirectory()) {
              await mergeReleasedDirectory(
                temp,
                path,
                store,
                proof.files[store],
              );
            } else {
              try {
                await moveEntry(temp, path);
              } catch (error) {
                if (
                  store === "ledger" ||
                  !(await pathInfo(path))?.isDirectory() ||
                  !(await pathInfo(temp))
                )
                  throw error;
                await mergeReleasedDirectory(
                  temp,
                  path,
                  store,
                  proof.files[store],
                );
              }
            }
          } else {
            await verifyExportStore(path, store, proof.files[store]);
          }
          await step?.(store);
        }
      }
      await writeDurableJson(
        join(ns.directory, "listener-epoch-floor"),
        state.lease.owner.epoch,
      );
      await writeDurableJson(ns.selector, {
        format: "legacy",
        generation: gen + 1,
      });
      await step?.("selector");
    });
  } finally {
    await state.close();
  }
  await finishJournalRetirement(ns, gen);
  await step?.("retired");
  return { format: "legacy" as const, generation: gen + 1 };
}

export function exportListenerState(options: {
  configRoot: string;
  serverUrl: string;
  cronPath?: string;
  leaseWaitMs?: number;
  step?: Probe;
}) {
  return withNamespaceLease(
    options.configRoot,
    options.serverUrl,
    (ns) =>
      exportLockedNamespace(
        ns,
        options.cronPath ?? join(ns.root, "crons.json"),
        options.step,
        options.leaseWaitMs,
      ),
    options.leaseWaitMs,
  );
}
