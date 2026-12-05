import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  acquireDurableFileLock,
  syncDirectoryAncestors,
} from "@/utils/durable-lock-async";
import {
  type AuthorityRecord,
  authorityPersistentPath,
  configureAuthorityPersistencePathForTests,
  isValidGeneration,
  type McpOriginatorRetirementState,
  mergeRecords,
  mergeRetirementIntents,
  readAuthorityRecords,
  writeAuthorityRecords,
} from "./mcp-originator-authority-file";

const AUTHORITY_RECORD_TTL_MS = 2 * 60 * 60 * 1000;
let recordTtlMs = AUTHORITY_RECORD_TTL_MS;

export type OriginatorIntent = {
  floor?: number;
  retiringTo: McpOriginatorRetirementState;
  at: number;
};

export interface OriginatorIntentLog {
  pending(): Pick<ReadonlyMap<string, OriginatorIntent>, "get" | "size"> &
    Iterable<[string, OriginatorIntent]>;
  put(runId: string, intent: OriginatorIntent): void;
  remove(runId: string, published: OriginatorIntent): void;
  durable(): Promise<void>;
}

function memoryLog(): OriginatorIntentLog {
  const rows = new Map<string, OriginatorIntent>();
  return {
    pending: () => rows,
    put: (id, intent) => {
      rows.set(id, intent);
    },
    remove: (id, intent) => {
      if (rows.get(id) === intent) rows.delete(id);
    },
    durable: async () => {},
  };
}

export type McpOriginatorAdmission =
  | { admitted: true }
  | { admitted: false; permanent: boolean };
type Admission = {
  id?: string;
  generation?: number;
  resolve: (value: McpOriginatorAdmission) => void;
};

type RetryClock = (retry: () => Promise<void>, delay: number) => () => void;

const scheduleRetry: RetryClock = (retry, delay) => {
  const timer = setTimeout(retry, delay);
  timer.unref();
  return () => clearTimeout(timer);
};

function createAuthority(path: string | null) {
  return {
    path,
    records: new Map<string, AuthorityRecord>(),
    log: memoryLog(),
    stamp: undefined as string | undefined,
    refreshing: undefined as Promise<void> | undefined,
    nextRefresh: undefined as Promise<void> | undefined,
    directorySynced: false,
    writing: false,
    retryClock: scheduleRetry,
    cancelRetry: undefined as (() => void) | undefined,
    retryMs: 1000,
    queue: [] as Admission[],
  };
}
let current = createAuthority(null);
function authority() {
  const path = authorityPersistentPath();
  if (current.path !== path) current = createAuthority(path);
  return current;
}

type Authority = ReturnType<typeof createAuthority>;

function expired(at: number) {
  return Date.now() - at > recordTtlMs;
}

function mergeSnapshot(state: Authority, disk: Map<string, AuthorityRecord>) {
  for (const [id, record] of disk) {
    if (expired(record.updatedAtMs)) disk.delete(id);
  }
  for (const [id, record] of state.records) {
    if (!expired(record.updatedAtMs))
      disk.set(id, mergeRecords(record, disk.get(id)));
  }
  return disk;
}

function refreshIfStale(state: Authority): Promise<void> {
  const path = state.path;
  if (!path) return Promise.resolve();
  if (state.nextRefresh) return state.nextRefresh;
  const observe = async () => {
    state.nextRefresh = undefined;
    let stamp = "absent";
    try {
      const s = await stat(path, { bigint: true });
      stamp = `${s.ino}:${s.mtimeNs}:${s.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (state.stamp === stamp) return;
    const disk = await readAuthorityRecords(path);
    state.records = mergeSnapshot(state, disk);
    state.stamp = stamp;
  };
  const refresh = (state.refreshing ?? Promise.resolve()).then(
    observe,
    observe,
  );
  state.refreshing = state.nextRefresh = refresh;
  return refresh;
}

function pending(state: Authority, id: string): boolean {
  const intent = state.log.pending().get(id);
  return !!intent && !expired(intent.at);
}

function allows(
  record: AuthorityRecord | undefined,
  generation: number | undefined,
  use: boolean,
) {
  return (
    !record ||
    expired(record.updatedAtMs) ||
    (record.state === "live" &&
      !record.retiringTo &&
      (record.floor === undefined ||
        (generation === undefined ? use : generation >= record.floor)))
  );
}

async function writeBatch(state: Authority): Promise<void> {
  const batch = state.queue.splice(0);
  const log = state.log;
  try {
    const intents = [...log.pending()];
    if (intents.length) await log.durable();
    const release = state.path
      ? await acquireDurableFileLock(state.path)
      : undefined;
    let verdicts: McpOriginatorAdmission[];
    try {
      const records = mergeSnapshot(
        state,
        state.path ? await readAuthorityRecords(state.path) : new Map(),
      );
      const nextPublication = state.queue.findIndex(
        (request) => request.id === undefined,
      );
      batch.push(
        ...state.queue.splice(
          0,
          nextPublication < 0 ? state.queue.length : nextPublication,
        ),
      );
      let changed = false;
      for (const [id, record] of records) {
        if (record.retiringTo) {
          records.set(id, {
            ...record,
            state: record.retiringTo,
            retiringTo: undefined,
          });
          changed = true;
        }
      }
      for (const [id, intent] of intents) {
        if (expired(intent.at)) continue;
        const record = {
          floor: intent.floor,
          state: intent.retiringTo,
          updatedAtMs: intent.at,
        };
        records.set(id, mergeRecords(record, records.get(id)));
        changed = true;
      }
      verdicts = batch.map(({ id, generation }): McpOriginatorAdmission => {
        if (id !== undefined) {
          if (pending(state, id) || !allows(records.get(id), generation, false))
            return { admitted: false, permanent: true };
          records.set(
            id,
            mergeRecords(
              { state: "live", floor: generation, updatedAtMs: Date.now() },
              records.get(id),
            ),
          );
          changed = true;
        }
        return { admitted: true };
      });
      if (changed && state.path) {
        if (!state.directorySynced) {
          await syncDirectoryAncestors(dirname(state.path));
          state.directorySynced = true;
        }
        await writeAuthorityRecords(state.path, records);
      }
      state.records = mergeSnapshot(state, records);
    } finally {
      await release?.();
    }
    for (const [id, intent] of intents) log.remove(id, intent);
    if (intents.length) await log.durable();
    for (const [index, request] of batch.entries()) {
      request.resolve(
        request.id !== undefined && pending(state, request.id)
          ? { admitted: false, permanent: true }
          : (verdicts[index] ?? { admitted: false, permanent: false }),
      );
    }
  } catch (error) {
    console.error("[mcp-originator-authority] publication failed", error);
    for (const request of batch)
      request.resolve({ admitted: false, permanent: false });
  }
}

function publish(
  state: Authority,
  id?: string,
  generation?: number,
): Promise<McpOriginatorAdmission> {
  const result = new Promise<McpOriginatorAdmission>((resolve) =>
    state.queue.push({ id, generation, resolve }),
  );
  if (!state.writing) {
    state.writing = true;
    void (async () => {
      try {
        do {
          await writeBatch(state);
        } while (state.queue.length);
      } finally {
        state.writing = false;
        if (state !== current || !state.log.pending().size) {
          state.cancelRetry?.();
          state.cancelRetry = undefined;
          state.retryMs = 1000;
        } else if (!state.cancelRetry) {
          state.cancelRetry = state.retryClock(async () => {
            state.cancelRetry = undefined;
            if (state === current && state.log.pending().size)
              await publish(state);
          }, state.retryMs);
          state.retryMs = Math.min(state.retryMs * 2, 60_000);
        }
      }
    })();
  }
  return result;
}

function putIntent(
  log: OriginatorIntentLog,
  id: string,
  retiringTo: McpOriginatorRetirementState,
  generation: number | undefined,
  at: number,
): void {
  log.put(
    id,
    mergedOriginatorIntent(log.pending().get(id), retiringTo, generation, at),
  );
}

export function mergedOriginatorIntent(
  existing: OriginatorIntent | undefined,
  retiringTo: McpOriginatorRetirementState,
  generation: number | undefined,
  at: number,
): OriginatorIntent {
  const prior = existing && !expired(existing.at) ? existing : undefined;
  const floor = Math.max(
    prior?.floor ?? -1,
    isValidGeneration(generation) ? generation : -1,
  );
  return {
    retiringTo:
      mergeRetirementIntents(prior?.retiringTo, retiringTo) ?? retiringTo,
    ...(floor >= 0 ? { floor } : {}),
    at: Math.max(prior?.at ?? 0, at),
  };
}

export async function attachOriginatorIntentLog(
  log: OriginatorIntentLog,
): Promise<void> {
  const state = authority();
  if (state.log !== log) {
    for (const [id, row] of state.log.pending()) {
      if (!expired(row.at))
        putIntent(log, id, row.retiringTo, row.floor, row.at);
    }
    state.log = log;
  }
  if (log.pending().size && !(await publish(state)).admitted)
    throw new Error("Cannot publish pending MCP originator retirements");
}

export function detachOriginatorIntentLog(log: OriginatorIntentLog): void {
  if (current.log === log) current.log = memoryLog();
}

export async function publishOfflineOriginatorIntents(
  path: string,
  log: OriginatorIntentLog,
): Promise<void> {
  const state = createAuthority(path);
  state.log = log;
  if (log.pending().size && !(await publish(state)).admitted)
    throw new Error("Cannot publish pending MCP originator retirements");
}

export async function admitMcpOriginatorDelivery(
  id: string,
  generation: number | undefined,
): Promise<McpOriginatorAdmission> {
  const state = authority();
  if (
    pending(state, id) ||
    (generation !== undefined && !isValidGeneration(generation))
  )
    return { admitted: false, permanent: true };
  return publish(state, id, generation);
}

export async function mcpOriginatorAuthorityPermitsUse(
  id: string,
  generation?: number,
): Promise<"yes" | "no" | "unknown"> {
  const state = authority();
  if (
    pending(state, id) ||
    (generation !== undefined && !isValidGeneration(generation))
  )
    return "no";
  try {
    await refreshIfStale(state);
    return !pending(state, id) &&
      allows(state.records.get(id), generation, true)
      ? "yes"
      : "no";
  } catch {
    return "unknown";
  }
}

async function retire(
  id: string,
  retiringTo: McpOriginatorRetirementState,
  generation?: number,
): Promise<boolean> {
  const state = authority();
  try {
    putIntent(state.log, id, retiringTo, generation, Date.now());
  } catch (error) {
    console.error("[mcp-originator-authority] retirement intent failed", error);
    return false;
  }
  return (await publish(state)).admitted;
}

export function markMcpOriginatorHeaderless(id: string, generation?: number) {
  return retire(id, "headerless", generation);
}
export function markMcpOriginatorTerminal(id: string, generation?: number) {
  return retire(id, "terminal", generation);
}

export function configureMcpOriginatorAuthorityPersistenceForTests(
  path: string | null,
): void {
  configureAuthorityPersistencePathForTests(path);
}

export function configureMcpOriginatorAuthorityTtlForTests(
  ttlMs: number | null,
): void {
  recordTtlMs = ttlMs ?? AUTHORITY_RECORD_TTL_MS;
}

export function configureOriginatorRetryClockForTests(clock: RetryClock): void {
  authority().retryClock = clock;
}

export function resetMcpOriginatorAuthority(): void {
  current.cancelRetry?.();
  current = createAuthority(authorityPersistentPath());
  recordTtlMs = AUTHORITY_RECORD_TTL_MS;
}

export async function readMcpOriginatorAuthorityForTests(id: string) {
  const state = authority();
  try {
    await refreshIfStale(state);
  } catch {
    return undefined;
  }
  const record = state.records.get(id);
  return record && !expired(record.updatedAtMs) ? record : undefined;
}
