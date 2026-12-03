import { randomUUID } from "node:crypto";
import { link, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import {
  getOwnProcessStartTime,
  isSameProcessRunning,
  processIdentityOf,
} from "@/utils/process-liveness";
import { sleep } from "@/utils/sleep";

export type FileLockOptions = {
  staleMs?: number;
  retryMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  reapOnlyDeadOwner?: boolean;
  publicationToken?: string;
};

type ResolvedOptions = Required<
  Omit<FileLockOptions, "signal" | "publicationToken">
> &
  Pick<FileLockOptions, "signal" | "publicationToken">;

const DEFAULT_OPTIONS: ResolvedOptions = {
  staleMs: 90_000,
  retryMs: 25,
  timeoutMs: 10_000,
  reapOnlyDeadOwner: false,
};

const CORRUPT_LOCK_GRACE_MS = 100;
export const MAX_FILE_LOCK_PERMIT_RECORD_BYTES = 4096;
const PUBLICATION_TOKEN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function fileLockPermitPath(lockPath: string, token: string): string {
  if (typeof token !== "string" || !PUBLICATION_TOKEN.test(token)) {
    throw new Error("Invalid file lock token");
  }
  return `${lockPath}.${token}.permit`;
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const release = await tryAcquireFileLock(lockPath, options);
  if (!release) throw new Error(`File lock timeout: ${lockPath}`);
  try {
    return await fn();
  } finally {
    await release();
  }
}

export async function tryAcquireFileLock(
  lockPath: string,
  options?: FileLockOptions,
): Promise<(() => Promise<void>) | null> {
  const opts: ResolvedOptions = { ...DEFAULT_OPTIONS, ...options };
  const start = Date.now();
  const payload = await ownerRecord(opts.publicationToken);
  const permit =
    opts.publicationToken === undefined
      ? undefined
      : fileLockPermitPath(lockPath, opts.publicationToken);
  if (permit && Buffer.byteLength(payload) > MAX_FILE_LOCK_PERMIT_RECORD_BYTES)
    throw new Error("File lock permit record exceeds the size limit");

  while (true) {
    opts.signal?.throwIfAborted();
    if (await publishExclusive(lockPath, payload, permit)) {
      return async () => {
        try {
          if (permit) await rm(permit, { force: true });
        } finally {
          await releaseIfHeld(lockPath, payload, opts);
        }
      };
    }
    if (await tryReapStaleLock(lockPath, opts)) continue;
    if (Date.now() - start >= opts.timeoutMs) return null;
    await sleep(opts.retryMs);
  }
}

async function ownerRecord(token: string = randomUUID()): Promise<string> {
  return JSON.stringify({
    ...processIdentityOf({
      pid: process.pid,
      started: await getOwnProcessStartTime(),
    }),
    acquiredAt: Date.now(),
    token,
  });
}

async function publishExclusive(
  path: string,
  payload: string,
  permit?: string,
): Promise<boolean> {
  const temporaryPath = permit ?? `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, payload, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST")
      await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
  let published = false;
  try {
    await link(temporaryPath, path);
    published = true;
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    return false;
  } finally {
    if (!permit || !published)
      await unlink(temporaryPath).catch(() => undefined);
  }
}

async function releaseIfHeld(
  lockPath: string,
  payload: string,
  opts: ResolvedOptions,
): Promise<void> {
  const remove = async () => {
    try {
      if ((await readFile(lockPath, "utf-8")) === payload) {
        await unlink(lockPath);
      }
    } catch {}
  };
  if (opts.reapOnlyDeadOwner) return remove();
  for (;;) {
    const marker = await acquireReapMarker(lockPath, payload);
    if (marker) {
      try {
        return await remove();
      } finally {
        await marker();
      }
    }
    await sleep(opts.retryMs);
  }
}

async function tryReapStaleLock(
  lockPath: string,
  opts: ResolvedOptions,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf-8");
  } catch {
    return true;
  }
  let acquiredAt: unknown;
  let owner: { pid?: unknown; started?: unknown; token?: unknown } = {};
  let isCorrupt = false;
  try {
    owner = JSON.parse(raw) as { pid?: unknown; started?: unknown };
    acquiredAt = (owner as { acquiredAt?: unknown }).acquiredAt;
  } catch {
    isCorrupt = true;
  }
  if (isCorrupt || typeof acquiredAt !== "number") {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(lockPath)).mtimeMs;
    } catch {
      return true;
    }
    if (Date.now() - mtimeMs <= CORRUPT_LOCK_GRACE_MS) {
      return false;
    }
    return removeIfUnchanged(lockPath, raw);
  }
  if (opts.reapOnlyDeadOwner) {
    const identity = processIdentityOf(owner);
    if (!identity) return false;
    if (await isSameProcessRunning(identity)) return false;
  } else if (Date.now() - acquiredAt <= opts.staleMs) {
    return false;
  }
  const permit =
    opts.publicationToken &&
    typeof owner.token === "string" &&
    PUBLICATION_TOKEN.test(owner.token)
      ? fileLockPermitPath(lockPath, owner.token)
      : undefined;
  return removeIfUnchanged(lockPath, raw, permit);
}

async function removeIfUnchanged(
  lockPath: string,
  expected: string,
  permit?: string,
): Promise<boolean> {
  const marker = await acquireReapMarker(lockPath);
  if (!marker) return false;
  try {
    let current: string;
    try {
      current = await readFile(lockPath, "utf-8");
    } catch {
      return true;
    }
    if (current !== expected) return false;
    if (permit) await rm(permit, { force: true });
    await unlink(lockPath);
    return true;
  } catch {
    return true;
  } finally {
    await marker();
  }
}

async function acquireReapMarker(
  lockPath: string,
  reapPayload?: string,
): Promise<(() => Promise<void>) | null> {
  const reapPath = `${lockPath}.reap`;
  const payload = reapPayload ?? (await ownerRecord());
  if (await publishExclusive(reapPath, payload)) {
    return async () => {
      try {
        if ((await readFile(reapPath, "utf-8")) === payload) {
          await unlink(reapPath);
        }
      } catch {}
    };
  }
  let raw: string;
  try {
    raw = await readFile(reapPath, "utf-8");
  } catch {
    return null;
  }
  let owner: { pid?: unknown; started?: unknown } = {};
  try {
    owner = JSON.parse(raw) as { pid?: unknown; started?: unknown };
  } catch {}
  const identity = processIdentityOf(owner);
  const alive = identity !== null && (await isSameProcessRunning(identity));
  if (alive) return null;
  try {
    if ((await readFile(reapPath, "utf-8")) === raw) await unlink(reapPath);
  } catch {}
  return null;
}
