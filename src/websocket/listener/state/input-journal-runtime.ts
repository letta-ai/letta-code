import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  attachOriginatorIntentLog,
  detachOriginatorIntentLog,
} from "@/agent/mcp-originator-authority";
import { getServerUrl } from "@/backend/api/server-url";
import { getCronFilePath } from "@/cron/cron-task-data";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { getDiskReserve } from "@/utils/disk-reserve";
import { releaseReserveOnFull } from "@/utils/disk-reserve-pressure";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";
import { listenerStartupDeadlineMs } from "@/websocket/listener/startup-deadline";
import { journalCronLog } from "@/websocket/listener/state/journal-cron";
import { drainJournalExecutors } from "@/websocket/listener/state/journal-executors";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import { createOriginatorIntentLog } from "@/websocket/listener/state/journal-service-logs";
import { bindTurnJournal } from "@/websocket/listener/state/journal-turn-store";
import { openListenerNamespace } from "@/websocket/listener/state/legacy-import";
import {
  listenerNamespace,
  pathInfo,
} from "@/websocket/listener/state/listener-format";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";
import type {
  ListenerConnectionState,
  ListenerRuntime,
} from "@/websocket/listener/types";
import { journalRequested } from "./journal-requested";

const unbind = new WeakMap<ListenerRuntime, () => void>();
const opening = new WeakMap<ListenerRuntime, Promise<void>>();
const closing = new Map<string, Promise<void>>();

export function exitOnJournalFailure(
  runtime: ListenerRuntime,
  error: Error,
): never {
  runtime.intentionallyClosed = true;
  console.error("Fatal listener journal failure", error);
  return process.exit(1);
}

async function openSelectedLegacyNamespace(
  runtime: ListenerRuntime,
  ns: ReturnType<typeof listenerNamespace>,
  open: () => ReturnType<typeof openListenerNamespace>,
) {
  const deadline = performance.now() + listenerStartupDeadlineMs();
  for (;;) {
    if (runtime.intentionallyClosed) return;
    try {
      if (
        !(await pathInfo(ns.selector)) &&
        !(await pathInfo(ns.transition)) &&
        !(await pathInfo(join(ns.journal, "ready")))
      )
        return;
      return await open();
    } catch (error) {
      const remaining = deadline - performance.now();
      if (
        remaining <= 0 ||
        !["EACCES", "EPERM", "EBUSY"].includes(
          (error as NodeJS.ErrnoException)?.code ?? "",
        )
      )
        throw error;
      await delay(Math.min(100, remaining));
    }
  }
}

async function initialize(runtime: ListenerRuntime): Promise<void> {
  const ledger = runtime.acceptedInputDispositionLedger;
  const requested = journalRequested();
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
  const path = ledger.explicitStorage
    ? (ledger.persistentPath ?? canonical)
    : canonical;
  if (!enabled && ledger.explicitStorage && !ledger.persistentPath) return;
  if (!ledger.explicitStorage && ledger.persistentPath)
    ledger.persistentPath = canonical;
  const dir = join(dirname(path), "listener-journal");
  const configRoot = resolveGlobalConfigDir();
  if (!enabled && path !== canonical) return;
  const root = process.env.LETTA_CONFIG_DIR;
  if (enabled && !isManagedCloudRuntime() && (!root || !isAbsolute(root)))
    throw new Error(
      "The opt-in listener journal requires an explicit managed configuration directory",
    );
  if (runtime.intentionallyClosed) return;
  await closing.get(path);
  if (runtime.intentionallyClosed) return;
  const open = () =>
    openListenerNamespace({
      configRoot,
      serverUrl: server,
      enabled,
      cronPath: getCronFilePath(),
      explicit: requested,
      source: process.env.LETTA_LISTENER_STATE_IMPORT,
      io: {
        releaseReserve: (error) =>
          releaseReserveOnFull(getDiskReserve(), dir, error),
        onFatal: (error) => exitOnJournalFailure(runtime, error),
      },
    });
  const store = enabled
    ? await open()
    : await openSelectedLegacyNamespace(
        runtime,
        listenerNamespace(configRoot, server),
        open,
      );
  if (!store) return;
  ledger.persistentPath = path;
  try {
    if (runtime.intentionallyClosed) {
      await store.close();
      return;
    }
    const journal = await JournalInputLedger.attach(store, ledger);
    await journal.retirePriorReservations();
    const log = createOriginatorIntentLog(store).authority;
    await attachOriginatorIntentLog(log);
    runtime.journalCronOccurrences = journalCronLog(store);
    const release = bindTurnJournal(
      store,
      defaultInterruptedTurnDirectory(),
      defaultTurnFinishedDirectory(),
    );
    unbind.set(runtime, () => {
      release();
      detachOriginatorIntentLog(log);
      delete runtime.journalCronOccurrences;
    });
  } catch (error) {
    detachOriginatorIntentLog(createOriginatorIntentLog(store).authority);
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
    !journalRequested()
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
    (!ledger.journal && (!opening.has(runtime) || !journalRequested()))
  )
    return;
  const done = Promise.allSettled([
    opening.get(runtime),
    drainJournalExecutors(runtime),
  ]).then(() => {
    unbind.get(runtime)?.();
    unbind.delete(runtime);
    return ledger.journal?.store.close();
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
