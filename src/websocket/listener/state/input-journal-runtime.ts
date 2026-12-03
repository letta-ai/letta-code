import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { getServerUrl } from "@/backend/api/server-url";
import { getDiskReserve } from "@/utils/disk-reserve";
import { releaseReserveOnFull } from "@/utils/disk-reserve-pressure";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";
import { importInputLedger } from "@/websocket/listener/state/input-journal-import";
import { drainJournalExecutors } from "@/websocket/listener/state/journal-executors";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { bindTurnJournal } from "@/websocket/listener/state/journal-turn-store";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { hasCode } from "@/websocket/listener/state/state-files";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";
import type {
  ListenerConnectionState,
  ListenerRuntime,
} from "@/websocket/listener/types";

const unbind = new WeakMap<ListenerRuntime, () => void>();
const opening = new WeakMap<ListenerRuntime, Promise<void>>();
const closing = new Map<string, Promise<void>>();

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

export function exitOnJournalFailure(
  runtime: ListenerRuntime,
  error: Error,
): never {
  runtime.intentionallyClosed = true;
  console.error("Fatal listener journal failure", error);
  return process.exit(1);
}

async function initialize(runtime: ListenerRuntime): Promise<void> {
  const ledger = runtime.acceptedInputDispositionLedger;
  const requested = process.env.LETTA_LISTENER_STATE_JOURNAL === "1";
  if (ledger.journal) return;
  let server: string;
  try {
    server = getServerUrl();
  } catch {
    server = process.env.LETTA_BASE_URL || "uninitialized";
  }
  const canonical = inputDispositionPersistentPath(server);
  const enabled =
    requested &&
    (!ledger.explicitStorage || ledger.persistentPath === canonical);
  if (enabled && (!server || server === "uninitialized"))
    throw new Error("Cannot resolve the listener journal server namespace");
  const path = enabled ? canonical : (ledger.persistentPath ?? canonical);
  if (!enabled && ledger.explicitStorage && !ledger.persistentPath) return;
  const dir = join(dirname(path), "listener-journal");
  if (!enabled) {
    if (await exists(join(dir, "ready")))
      throw new Error(
        "This namespace requires the listener journal or a verified reverse export",
      );
    return;
  }
  const root = process.env.LETTA_CONFIG_DIR;
  if (!root || !isAbsolute(root))
    throw new Error(
      "The opt-in listener journal requires an explicit managed configuration directory",
    );
  if (runtime.intentionallyClosed) return;
  const predecessor = closing.get(path);
  ledger.persistentPath = path;
  if (await exists(path))
    throw new Error(
      "Use an offline input export and a separate managed journal root",
    );
  await predecessor;
  if (runtime.intentionallyClosed) return;
  const source = process.env.LETTA_LISTENER_STATE_IMPORT;
  const store = await ListenerStateStore.open({
    configRoot: resolveGlobalConfigDir(),
    serverUrl: server,
    initial: source ? (values) => importInputLedger(source, values) : undefined,
    io: {
      releaseReserve: (error) =>
        releaseReserveOnFull(getDiskReserve(), dir, error),
      onFatal: (error) => exitOnJournalFailure(runtime, error),
    },
  });
  try {
    if (runtime.intentionallyClosed) {
      await store.close();
      return;
    }
    const journal = await JournalInputLedger.attach(store, ledger);
    await journal.retirePriorReservations();
    unbind.set(
      runtime,
      bindTurnJournal(
        store,
        defaultInterruptedTurnDirectory(),
        defaultTurnFinishedDirectory(),
      ),
    );
  } catch (error) {
    delete ledger.journal;
    await store.close();
    throw error;
  }
}

export function initializeInputJournal(
  runtime: ListenerRuntime,
): Promise<void> | undefined {
  if (
    !runtime.acceptedInputDispositionLedger?.persistentPath &&
    process.env.LETTA_LISTENER_STATE_JOURNAL !== "1"
  )
    return;
  let task = opening.get(runtime);
  if (!task) {
    task = initialize(runtime);
    opening.set(runtime, task);
    void task.catch(() => {
      if (opening.get(runtime) === task) opening.delete(runtime);
    });
  }
  return task;
}

export function closeInputJournal(runtime: ListenerRuntime): void {
  const ledger = runtime.acceptedInputDispositionLedger,
    path = ledger.persistentPath;
  if (
    !path ||
    (!ledger.journal && process.env.LETTA_LISTENER_STATE_JOURNAL !== "1")
  )
    return;
  const done = Promise.allSettled([
    opening.get(runtime),
    drainJournalExecutors(runtime),
  ])
    .then(() => ledger.journal?.store.close())
    .finally(() => {
      unbind.get(runtime)?.();
      unbind.delete(runtime);
    });
  closing.set(path, done);
  void done
    .catch((error) => console.error("Closing listener journal failed", error))
    .finally(() => {
      if (closing.get(path) === done) closing.delete(path);
    });
}

export function openConnectionInputJournal(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
): Promise<boolean> | undefined {
  return initializeInputJournal(runtime)?.then(
    () =>
      !runtime.intentionallyClosed &&
      runtime.connections.get(connection.id) === connection,
  );
}
