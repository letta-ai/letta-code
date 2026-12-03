import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { syncDirectory } from "@/utils/durable-lock-async";
import { cronOwnerAlive, currentCronIdentity } from "./process-identity";

export const CRON_LOCK_NAME = "crons.lock";
export const OWNER_FILE = "owner.json";
export const STALE_AGE_MS = 30_000;
export interface CronLockOwner {
  pid: number;
  token: string;
  acquired_at: number;
  started?: string;
  process_start_ticks?: string | null;
  boot_id?: string | null;
}

export function isCronLockPayload(name: string): boolean {
  return (
    name === OWNER_FILE ||
    (name.startsWith("crons.json.") && name.endsWith(".tmp"))
  );
}

function race(error: unknown): boolean {
  return ["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

async function owner(lock: string): Promise<CronLockOwner | null | undefined> {
  try {
    return JSON.parse(await readFile(join(lock, OWNER_FILE), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function reapStaleCronLock(
  lock: string,
  beforeRename?: () => Promise<void>,
): Promise<void> {
  const observed = await stat(lock, { bigint: true });
  const prior = await owner(lock);
  if (
    Date.now() - (prior?.acquired_at ?? Number(observed.mtimeMs)) <=
      STALE_AGE_MS ||
    (prior && (await cronOwnerAlive(prior)))
  )
    return;
  if (prior === undefined) {
    await beforeRename?.();
    try {
      await rmdir(lock);
      await syncDirectory(dirname(lock));
    } catch (error) {
      if (!race(error)) throw error;
    }
    return;
  }
  const pin = `.reap-${randomUUID()}`;
  const retired = `${lock}.stale-${observed.dev}-${observed.ino}`;
  await writeFile(join(lock, pin), "", { flag: "wx" });
  try {
    await beforeRename?.();
    const current = await stat(lock, { bigint: true });
    if (
      observed.dev !== current.dev ||
      observed.ino !== current.ino ||
      prior?.token !== (await owner(lock))?.token
    )
      return;
    await rename(lock, retired);
    await syncDirectory(dirname(lock));
    for (const name of (await readdir(retired)).filter(isCronLockPayload)) {
      await rm(join(retired, name), { force: true });
    }
  } finally {
    for (const directory of [lock, retired]) {
      await rm(join(directory, pin), { force: true });
    }
    await rmdir(retired).catch((error) => {
      if (!race(error)) throw error;
    });
  }
}

export async function withCronLock<T>(
  dir: string,
  operation: (lock: {
    directory: string;
    assertOwner(): Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  const lock = join(dir, CRON_LOCK_NAME);
  const token = randomUUID();
  const candidate = `${lock}.owner-${token}`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const identity: CronLockOwner = {
    pid: process.pid,
    token,
    acquired_at: Date.now(),
    ...(await currentCronIdentity()),
  };
  const deadline = performance.now() + 5000;
  const assertOwner = async () => {
    if ((await owner(lock))?.token !== token)
      throw new Error("Cron lock ownership changed");
  };
  try {
    await writeFile(candidate, JSON.stringify(identity), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    for (;;) {
      try {
        await mkdir(lock, { mode: 0o700 });
        await link(candidate, join(lock, OWNER_FILE));
        break;
      } catch (error) {
        if (!race(error)) throw error;
      }
      await reapStaleCronLock(lock).catch((error) => {
        if (!race(error)) throw error;
      });
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new Error("Failed to acquire crons.lock — timed out after 5s");
      await sleep(Math.min(50 + Math.random() * 50, remaining));
    }
  } finally {
    await rm(candidate, { force: true, maxRetries: 3 }).catch(() => {});
  }
  try {
    await syncDirectory(lock);
    await syncDirectory(dir);
    await assertOwner();
    return await operation({ directory: lock, assertOwner });
  } finally {
    if ((await owner(lock))?.token === token) {
      const released = `${lock}.released-${token}`;
      await rename(lock, released);
      await syncDirectory(dir);
      await rm(released, { recursive: true, force: true });
    }
  }
}
