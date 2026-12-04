import { link, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import {
  type ListenerNamespace,
  moveEntry,
  pathInfo,
  removeEntry,
  writeDurableJson,
} from "@/websocket/listener/state/listener-format";
import {
  durableDirectory,
  optionalBytes,
  publishExclusive,
  syncDirectory,
} from "@/websocket/listener/state/state-files";

export const legacyStores = ["ledger", "turns", "terminals"] as const;
export type LegacyStore = (typeof legacyStores)[number];
export type ImportPoint =
  | "before-fence"
  | "ledger-linked"
  | "turns-moved"
  | "terminals-moved"
  | "ledger"
  | "turns"
  | "terminals"
  | "import"
  | "snapshot"
  | "installed"
  | "selector"
  | "ready"
  | "ledger-archived"
  | "turns-archived"
  | "archived";
export type ImportProbe = (point: ImportPoint) => void | Promise<void>;
export function tombstone(generation: number) {
  return { version: 99, listenerGeneration: generation };
}
export function importing(path: string, gen: number) {
  return `${path}.importing-${gen}`;
}
export async function isTombstone(path: string, gen: number): Promise<boolean> {
  const stat = await pathInfo(path);
  const bytes = Buffer.from(JSON.stringify(tombstone(gen)));
  return (
    !!stat?.isFile() &&
    stat.size === BigInt(bytes.length) &&
    (await readFile(path)).equals(bytes)
  );
}

export async function withLedgerLock<T>(
  ns: ListenerNamespace,
  run: () => Promise<T>,
) {
  const release = await acquireDurableFileLock(ns.ledger);
  try {
    return await run();
  } finally {
    await release();
  }
}

export function legacyRecordLock(name: string) {
  if (name.endsWith(".json") || /\.json\.recovery-[0-9a-f]{24}$/.test(name))
    return;
  return /^(.+\.json)\.lock(?:$|\.|-)/.exec(name)?.[1];
}

async function fenceRecordDirectory(
  path: string,
  backup: string,
  gen: number,
  moved: () => void | Promise<void> | undefined,
) {
  const releases: ((movedParent?: string) => Promise<void>)[] = [];
  try {
    const prior = await pathInfo(path);
    if (prior) {
      if (!prior.isDirectory())
        throw new Error("Unexpected legacy record directory");
      const active = new Set((await readdir(path)).map(legacyRecordLock));
      for (const name of active) {
        if (name) releases.push(await acquireDurableFileLock(join(path, name)));
      }
      await moveEntry(path, backup);
      await moved();
    }
    if (
      !(await publishExclusive(
        path,
        Buffer.from(JSON.stringify(tombstone(gen))),
      ))
    )
      throw new Error(
        "A legacy writer recreated its record directory; both copies were preserved",
      );
  } finally {
    const installed =
      releases.length && (await pathInfo(backup)) ? backup : path;
    await Promise.all(releases.map((release) => release(installed)));
  }
}

export async function fenceLegacyStores(
  ns: ListenerNamespace,
  gen: number,
  step?: ImportProbe,
) {
  await withLedgerLock(ns, async () => {
    for (const store of legacyStores) {
      const path = ns[store],
        backup = importing(path, gen);
      await durableDirectory(dirname(path));
      if (await pathInfo(backup))
        throw new Error("Unclaimed legacy import backup");
      if (store === "ledger") {
        const prior = await pathInfo(path);
        if (prior) {
          if (!prior.isFile())
            throw new Error("Unexpected legacy input ledger");
          await link(path, backup);
          await syncDirectory(dirname(path));
          await step?.("ledger-linked");
        }
        await writeDurableJson(path, tombstone(gen));
      } else {
        await fenceRecordDirectory(path, backup, gen, () =>
          step?.(store === "turns" ? "turns-moved" : "terminals-moved"),
        );
      }
      await step?.(store);
    }
  });
}

export async function restoreLegacyFences(ns: ListenerNamespace, gen: number) {
  await withLedgerLock(ns, async () => {
    for (const store of [...legacyStores].reverse()) {
      const path = ns[store],
        backup = importing(path, gen);
      const prior = await pathInfo(backup),
        live = await pathInfo(path);
      const fenced = await isTombstone(path, gen);
      if (prior && live && !fenced) {
        if (
          store === "ledger" &&
          prior.dev === live.dev &&
          prior.ino === live.ino
        ) {
          await removeEntry(backup);
          continue;
        }
        throw new Error(
          "A legacy writer recreated its store; both copies were preserved",
        );
      }
      if (prior && store === "ledger") await moveEntry(backup, path);
      else {
        if (fenced) await removeEntry(path);
        if (prior) await moveEntry(backup, path);
      }
    }
  });
}

export async function verifyLegacyFences(
  ns: ListenerNamespace,
  generation: number,
) {
  for (const store of legacyStores) {
    if (!(await isTombstone(ns[store], generation)))
      throw new Error("Missing legacy store fence");
  }
}

export async function finishLegacyImport(
  ns: ListenerNamespace,
  gen: number,
  step?: ImportProbe,
) {
  await verifyLegacyFences(ns, gen);
  let archived = false;
  for (const store of legacyStores) {
    const path = ns[store],
      backup = importing(path, gen);
    const target = `${path}.imported-${gen}`;
    if (await pathInfo(backup)) {
      if (await pathInfo(target))
        throw new Error("Conflicting legacy import archives");
      await moveEntry(backup, target);
      if (store !== "terminals") await step?.(`${store}-archived`);
      archived = true;
    } else if (await pathInfo(target)) {
      archived = true;
    }
  }
  if (archived) await maintainLegacyArchives(ns, gen, true);
  await removeEntry(ns.transition);
}

const ARCHIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function maintainLegacyArchives(
  ns: ListenerNamespace,
  generation: number,
  added = false,
) {
  const path = join(ns.directory, "listener-import-archives");
  const bytes = await optionalBytes(path);
  if (!bytes && !added) return;
  const entries: unknown = bytes ? JSON.parse(bytes.toString()) : [];
  if (!Array.isArray(entries)) throw new Error("Invalid legacy archive list");
  const kept: { generation: number; until: number }[] = [];
  for (const entry of entries) {
    if (
      !Number.isSafeInteger(entry?.generation) ||
      entry.generation < 1 ||
      entry.generation > generation ||
      !Number.isSafeInteger(entry.until) ||
      entry.until <= 0
    )
      throw new Error("Invalid legacy archive retention");
    if (entry.until > Date.now()) kept.push(entry);
    else {
      for (const store of legacyStores) {
        const target = `${ns[store]}.imported-${entry.generation}`;
        if (await pathInfo(target))
          await removeEntry(target, store !== "ledger");
      }
    }
  }
  const changed = kept.length !== entries.length;
  if (added && !entries.some((entry) => entry.generation === generation))
    kept.push({ generation, until: Date.now() + ARCHIVE_WINDOW_MS });
  else if (!changed) return;
  if (kept.length) await writeDurableJson(path, kept);
  else await removeEntry(path);
}
