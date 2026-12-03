import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";
import { ProcessLease } from "@/websocket/listener/state/process-lease";
import {
  durableDirectory,
  hasCode,
  optionalBytes,
  replaceFile,
  syncDirectory,
} from "@/websocket/listener/state/state-files";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";

export type ListenerFormat = {
  format: "journal" | "legacy";
  generation: number;
};
export type ListenerNamespace = ReturnType<typeof listenerNamespace>;
export function listenerNamespace(root: string, serverUrl: string) {
  const ledger = inputDispositionPersistentPath(serverUrl, root);
  const directory = dirname(ledger);
  return {
    root,
    serverUrl,
    ledger,
    directory,
    journal: join(directory, "listener-journal"),
    selector: join(directory, "listener-format"),
    transition: join(directory, "listener-transition"),
    turns: defaultInterruptedTurnDirectory(serverUrl, root),
    terminals: defaultTurnFinishedDirectory(serverUrl, root),
  };
}

export async function withNamespaceLease<T>(
  root: string,
  serverUrl: string,
  run: (ns: ListenerNamespace) => Promise<T>,
  waitMs?: number,
): Promise<T> {
  await durableDirectory(root);
  const ns = listenerNamespace(await realpath(root), serverUrl);
  const fence = join(ns.directory, "listener-format-owners");
  await durableDirectory(fence);
  const lease = await ProcessLease.acquire(fence, waitMs);
  try {
    return await run(ns);
  } finally {
    await lease.release();
  }
}

export async function pathInfo(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
}

export async function writeDurableJson(path: string, value: unknown) {
  const temp = join(dirname(path), `.pending-${randomUUID()}`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await replaceFile(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function moveEntry(from: string, to: string) {
  if (process.platform === "win32" && (await pathInfo(from))?.isFile())
    return replaceFile(from, to);
  await rename(from, to);
  await syncDirectory(dirname(to));
  if (dirname(from) !== dirname(to)) await syncDirectory(dirname(from));
}

export async function removeEntry(path: string, recursive = false) {
  await rm(path, { force: true, recursive });
  await syncDirectory(dirname(path));
}

export async function readListenerFormat(
  ns: ListenerNamespace,
): Promise<ListenerFormat> {
  const bytes = await optionalBytes(ns.selector);
  if (!bytes) return { format: "legacy", generation: 0 };
  const value = JSON.parse(bytes.toString());
  if (
    !value ||
    !["journal", "legacy"].includes(value.format) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1
  )
    throw new Error("Invalid listener format selector");
  return value;
}

export type Transition = {
  kind: "import" | "export";
  generation: number;
  adopt?: boolean;
  cut?: number;
};
export async function readTransition(
  ns: ListenerNamespace,
): Promise<Transition | undefined> {
  const bytes = await optionalBytes(ns.transition);
  if (!bytes) return;
  const value = JSON.parse(bytes.toString());
  if (
    !value ||
    !["import", "export"].includes(value.kind) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    (value.cut !== undefined &&
      (!Number.isSafeInteger(value.cut) || value.cut < 0)) ||
    (value.adopt !== undefined && typeof value.adopt !== "boolean")
  )
    throw new Error("Invalid listener format transition");
  return value;
}

export async function verifyJournalGeneration(
  ns: ListenerNamespace,
  generation: number,
) {
  if (
    (await optionalBytes(join(ns.journal, "generation")))?.toString() !==
    String(generation)
  )
    throw new Error("Selected journal generation is missing or changed");
}
