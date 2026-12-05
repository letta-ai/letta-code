import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { importInputLedger } from "@/websocket/listener/state/input-journal-import";
import { JournalLayout } from "@/websocket/listener/state/journal-layout";
import {
  INLINE_BYTES,
  JournalValues,
  type StateOp,
} from "@/websocket/listener/state/journal-values";
import { exportLockedNamespace } from "@/websocket/listener/state/legacy-export";
import {
  fenceLegacyStores,
  finishLegacyImport,
  type ImportProbe,
  importing,
  legacyStores,
  maintainLegacyArchives,
  restoreLegacyFences,
  verifyLegacyFences,
} from "@/websocket/listener/state/legacy-fences";
import {
  type ImportReport,
  importLegacyRecords,
} from "@/websocket/listener/state/legacy-record-codec";
import {
  type ListenerFormat,
  type ListenerNamespace,
  moveEntry,
  pathInfo,
  readListenerFormat,
  readTransition,
  removeEntry,
  type Transition,
  verifyJournalGeneration,
  withNamespaceLease,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import {
  ListenerStateStore,
  type StoreOptions,
} from "@/websocket/listener/state/listener-state-store";
import {
  durableDirectory,
  optionalBytes,
} from "@/websocket/listener/state/state-files";

export async function recoverUnpublishedImport(
  ns: ListenerNamespace,
  format: ListenerFormat,
  tx: Transition,
) {
  if (
    tx.kind !== "import" ||
    format.format !== "legacy" ||
    format.generation + 1 !== tx.generation
  )
    throw new Error("Listener import and selector generations disagree");
  await restoreLegacyFences(ns, tx.generation);
  await removeEntry(importing(ns.journal, tx.generation), true);
  if (!tx.adopt && (await pathInfo(ns.journal))) {
    const proof = await optionalBytes(join(ns.journal, "generation"));
    if (proof?.toString() !== String(tx.generation))
      throw new Error("Unknown unpublished journal generation");
    await removeEntry(ns.journal, true);
  }
  await removeEntry(ns.transition);
}

async function buildGeneration(
  ns: ListenerNamespace,
  gen: number,
  source: string | undefined,
  step?: ImportProbe,
) {
  const dir = importing(ns.journal, gen);
  await durableDirectory(dir);
  await writeDurableJson(join(dir, "generation"), gen);
  if (gen > 1) {
    const floor = Number(
      (
        await optionalBytes(join(ns.directory, "listener-epoch-floor"))
      )?.toString(),
    );
    if (!Number.isSafeInteger(floor) || floor < 1)
      throw new Error("Missing retired listener epoch");
    await writeDurableJson(join(dir, "epoch-floor"), floor);
  }
  const values = new JournalValues(dir);
  const report: ImportReport = {
    counts: { inputs: 0, reservations: 0, turns: 0, lineages: 0, terminals: 0 },
    sources: {},
  };
  const now = Date.now();
  try {
    const layout = await JournalLayout.open(dir, async () => {
      const local = importing(ns.ledger, gen);
      const named = source && (await realpath(source));
      const external =
        named && named !== (await realpath(ns.ledger)) ? named : undefined;
      if (external && (await pathInfo(local)))
        throw new Error("Two legacy input ledger sources");
      const path = external ?? local;
      const rows: StateOp[] =
        source || (await pathInfo(path))
          ? await importInputLedger(path, values, {
              now,
              report(hash, entries, reservations) {
                report.sources.ledger = hash;
                report.counts.inputs = entries;
                report.counts.reservations = reservations;
              },
            })
          : [];
      await step?.("import");
      const records = await importLegacyRecords(
        importing(ns.turns, gen),
        importing(ns.terminals, gen),
        values,
        report,
        now,
      );
      for (const row of records) {
        if (
          typeof row.value === "string" &&
          Buffer.byteLength(row.value) > INLINE_BYTES
        )
          rows.push({ ...row, value: await values.prepare(row.value) });
        else rows.push(row);
      }
      for (const row of rows)
        if (row.value && typeof row.value === "object")
          await values.verify(row.value);
      return rows;
    });
    await layout.close();
    await writeDurableJson(join(dir, "import-report"), report);
    await step?.("snapshot");
    await moveEntry(dir, ns.journal);
    await step?.("installed");
  } finally {
    await values.close();
  }
}

async function verifyDestinations(ns: ListenerNamespace, generation: number) {
  for (const path of [ns.ledger, ns.turns, ns.terminals, ns.journal]) {
    if (
      (await pathInfo(importing(path, generation))) ||
      (await pathInfo(`${path}.imported-${generation}`))
    )
      throw new Error("An unclaimed listener import backup already exists");
  }
}

export async function openListenerNamespace(
  options: StoreOptions & {
    enabled: boolean;
    source?: string;
    step?: ImportProbe;
    explicit?: boolean;
    cronPath?: string;
  },
): Promise<ListenerStateStore | undefined> {
  const { configRoot, serverUrl, enabled, step } = options;
  return withNamespaceLease(
    configRoot,
    serverUrl,
    async (ns) => {
      let format = await readListenerFormat(ns);
      let tx = await readTransition(ns);
      if (format.generation > 0)
        await maintainLegacyArchives(ns, format.generation);
      if (tx?.kind === "export") {
        format = await exportLockedNamespace(
          ns,
          options.cronPath ?? join(ns.root, "crons.json"),
          undefined,
          options.leaseWaitMs,
        );
        tx = undefined;
      }
      if (tx && format.format === "legacy") {
        await recoverUnpublishedImport(ns, format, tx);
        tx = undefined;
      }
      if (
        !enabled &&
        (format.format === "journal" ||
          (await pathInfo(join(ns.journal, "ready"))))
      )
        throw new Error(
          "This namespace requires the listener journal. Set LETTA_LISTENER_STATE_JOURNAL=1 or run server --export-listener-state before starting in legacy mode",
        );
      if (
        !enabled ||
        (format.format === "legacy" &&
          format.generation > 0 &&
          !options.explicit)
      )
        return;
      let store: ListenerStateStore | undefined;
      try {
        if (format.format === "legacy") {
          const generation = format.generation + 1;
          const adopt = !!(await pathInfo(join(ns.journal, "ready")));
          if (!adopt && (await pathInfo(ns.journal)))
            throw new Error(
              "Unexpected private journal without an import transition",
            );
          if (
            adopt &&
            (options.source ||
              (
                await Promise.all(legacyStores.map((k) => pathInfo(ns[k])))
              ).some(Boolean))
          )
            throw new Error(
              "Both a previous journal and legacy stores exist; cannot determine authority",
            );
          if (!Number.isSafeInteger(generation))
            throw new Error("Listener format generation exhausted");
          await verifyDestinations(ns, generation);
          if (adopt)
            store = await ListenerStateStore.open({
              ...options,
              configRoot: ns.root,
              published: true,
            });
          tx = { kind: "import", generation, adopt };
          await writeDurableJson(ns.transition, tx);
          await step?.("before-fence");
          try {
            await fenceLegacyStores(ns, generation, step);
            if (!adopt)
              await buildGeneration(ns, generation, options.source, step);
            else
              await writeDurableJson(
                join(ns.journal, "generation"),
                generation,
              );
            format = { format: "journal", generation };
            await writeDurableJson(ns.selector, format);
          } catch (error) {
            const selected = await readListenerFormat(ns);
            if (selected.format === "legacy")
              await recoverUnpublishedImport(ns, selected, tx);
            throw error;
          }
          await step?.("selector");
        }
        if (tx && tx.generation !== format.generation)
          throw new Error("Published import generation mismatch");
        await verifyJournalGeneration(ns, format.generation);
        if (!tx) await verifyLegacyFences(ns, format.generation);
        store ??= await ListenerStateStore.open({
          ...options,
          configRoot: ns.root,
          published: true,
        });
        if (tx) {
          await step?.("ready");
          await finishLegacyImport(ns, format.generation, step);
          await step?.("archived");
        }
        return store;
      } catch (error) {
        await store?.close();
        throw error;
      }
    },
    options.leaseWaitMs,
  );
}
