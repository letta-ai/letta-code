import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readLinuxProcessStat } from "./linux-process-stat";
import { getProcessStartTime, isProcessAlive } from "./process-liveness";

type Owner = { token: string; pid: number; processStart: string | null };

function hasCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException)?.code ?? "");
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } catch (error) {
    if (!hasCode(error, "EINVAL", "ENOTSUP", "EOPNOTSUPP")) throw error;
  } finally {
    await directory.close();
  }
}

export async function syncDirectoryAncestors(directory: string): Promise<void> {
  let parent = dirname(directory);
  while (parent !== directory) {
    await syncDirectory(parent);
    directory = parent;
    parent = dirname(directory);
  }
}

async function writeExclusive(
  path: string,
  text: string,
  mode: number,
): Promise<void> {
  const file = await open(path, "wx", mode);
  try {
    await file.writeFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function retryWindowsFileOperation(
  platform: NodeJS.Platform,
  operation: () => Promise<void>,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await operation();
      return;
    } catch (error) {
      if (
        platform !== "win32" ||
        attempt >= 9 ||
        !hasCode(error, "EPERM", "EBUSY", "EACCES")
      )
        throw error;
      await sleep(10 * (attempt + 1));
    }
  }
}

export async function publishFile(
  path: string,
  text: string,
  mode = 0o600,
  staging?: { directory: string; assertOwner(): Promise<void> },
  { platform = process.platform, renameFile = rename, removeFile = rm } = {},
): Promise<void> {
  const tmp = join(
    staging?.directory ?? dirname(path),
    `${basename(path)}.${randomUUID()}.tmp`,
  );
  try {
    await writeExclusive(tmp, text, mode);
    await retryWindowsFileOperation(platform, async () => {
      await staging?.assertOwner();
      await renameFile(tmp, path);
    });
  } catch (error) {
    await retryWindowsFileOperation(platform, () =>
      removeFile(tmp, { force: true }),
    ).catch(() => {});
    throw error;
  }
  await syncDirectory(dirname(path));
}

async function processStart(pid: number): Promise<string | null> {
  return process.platform === "linux"
    ? ((await readLinuxProcessStat(pid))?.startTicks ?? null)
    : getProcessStartTime(pid);
}

async function alive(owner: Owner): Promise<boolean> {
  if (!isProcessAlive(owner.pid)) return false;
  if (process.platform === "linux") {
    const proc = await readLinuxProcessStat(owner.pid);
    return (
      !proc?.dead &&
      (!owner.processStart || !proc || proc.startTicks === owner.processStart)
    );
  }
  if (owner.processStart === null) return true;
  const actual = await processStart(owner.pid);
  return actual === null || actual === owner.processStart;
}

async function readOwner(path: string): Promise<Owner> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096)
      throw new Error("Invalid durable lock owner file");
    const owner = JSON.parse(await file.readFile("utf8")) as Owner;
    if (
      !owner ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.token !== "string" ||
      !/^[A-Za-z0-9-]{1,128}$/.test(owner.token) ||
      (owner.processStart !== null && typeof owner.processStart !== "string")
    ) {
      throw new Error("Invalid durable lock owner");
    }
    return owner;
  } finally {
    await file.close();
  }
}

function ownerName(owner: Owner): string {
  return `${owner.pid}-${owner.token}.json`;
}

async function identity(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

async function removeLink(path: string, expected: string): Promise<void> {
  if ((await identity(path)) !== expected) return;
  await unlink(path);
  await syncDirectory(dirname(path));
}

async function recoverLegacy(path: string): Promise<boolean> {
  const marker = `${path}.recovery`;
  const id = await identity(marker);
  if (!id) return false;
  const owner = await readOwner(marker);
  if (!(await alive(owner))) {
    await removeLink(path, id);
    await removeLink(join(`${path}-owners`, ownerName(owner)), id);
    await removeLink(marker, id);
  }
  return true;
}

async function incumbent(path: string) {
  const names = await readdir(path);
  const [firstName, secondName] = names;
  if (!firstName) return null;
  const first = join(path, firstName);
  const owner = await readOwner(first);
  const stable = ownerName(owner);
  if (
    names.some((name) => name !== stable && name !== ".installing") ||
    (secondName &&
      (await identity(first)) !== (await identity(join(path, secondName))))
  ) {
    throw new Error("Invalid durable lock owner filename");
  }
  return { owner, name: names.includes(stable) ? stable : ".installing" };
}

async function sweepCandidates(path: string): Promise<boolean> {
  const parent = dirname(path);
  const prefix = `${basename(path)}.candidate-`;
  const entries = (await readdir(parent, { withFileTypes: true })).filter(
    (e) => e.isDirectory() && e.name.startsWith(prefix),
  );
  let busy = entries.length > 128;
  for (const entry of entries.slice(0, 128)) {
    const candidate = join(parent, entry.name);
    const pid = Number(entry.name.slice(prefix.length).split("-", 1)[0]);
    const current = await incumbent(candidate).catch(() => null);
    if (
      current
        ? await alive(current.owner)
        : !Number.isSafeInteger(pid) || pid <= 0 || isProcessAlive(pid)
    ) {
      busy = true;
    } else {
      await rm(candidate, { recursive: true, force: true });
      await syncDirectory(parent);
    }
  }
  return busy;
}

async function removeEmpty(path: string): Promise<void> {
  try {
    await rmdir(path);
    await syncDirectory(dirname(path));
  } catch (error) {
    if (!hasCode(error, "ENOENT", "ENOTEMPTY", "EEXIST")) throw error;
  }
}

async function recoverIncumbent(path: string): Promise<void> {
  try {
    const current = await incumbent(path);
    if (!current) {
      if (!(await sweepCandidates(path))) await removeEmpty(path);
      return;
    }
    if (await alive(current.owner)) return;
    const file = join(path, current.name);
    if ((await readOwner(file)).token !== current.owner.token) return;
    await unlink(file);
    await removeEmpty(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    if (!hasCode(error, "ENOTDIR")) throw error;
    if (!(await alive(await readOwner(path)))) {
      try {
        await link(path, `${path}.recovery`);
        await syncDirectory(dirname(path));
      } catch (linkError) {
        if (!hasCode(linkError, "ENOENT", "EEXIST")) throw linkError;
      }
    }
  }
}

async function install(lock: string, owner: Owner): Promise<boolean> {
  const name = ownerName(owner);
  const candidate = `${lock}.candidate-${owner.pid}-${owner.token}-${randomUUID()}`;
  const source = join(candidate, name);
  const installing = join(lock, ".installing");
  await mkdir(candidate, { mode: 0o700 });
  try {
    await writeExclusive(source, JSON.stringify(owner), 0o600);
    await syncDirectory(candidate);
    await mkdir(lock, { mode: 0o700 });
    const directory = await identity(lock);
    const file = await identity(source);
    let installed = false;
    try {
      await link(source, installing);
      const names = await readdir(lock);
      if (
        (await identity(lock)) !== directory ||
        names.length !== 1 ||
        names[0] !== ".installing"
      )
        return false;
      await link(source, join(lock, name));
      await syncDirectory(lock);
      await unlink(installing);
      await syncDirectory(lock);
      await syncDirectory(dirname(lock));
      installed = true;
      return true;
    } catch (error) {
      if (file) await removeLink(join(lock, name), file);
      throw error;
    } finally {
      if (file && !installed) await removeLink(installing, file);
    }
  } finally {
    await rm(candidate, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {},
    );
  }
}

let ownStart: string | null = null;

export async function acquireDurableFileLock(
  path: string,
  waitMs = 2000,
): Promise<(movedParent?: string) => Promise<void>> {
  const parent = dirname(path);
  const lock = `${path}.lock`;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  ownStart ??= await processStart(process.pid);
  const owner = {
    token: randomUUID(),
    pid: process.pid,
    processStart: ownStart,
  };
  const deadline = performance.now() + waitMs;
  await sweepCandidates(lock);
  for (;;) {
    try {
      if (!(await recoverLegacy(lock))) {
        if (await identity(lock)) await recoverIncumbent(lock);
        else if (await install(lock, owner)) break;
      }
    } catch (error) {
      if (!hasCode(error, "ENOENT", "EEXIST", "ENOTEMPTY", "EPERM", "EACCES"))
        throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0)
      throw new Error("Timed out acquiring durable filesystem lock");
    await sleep(Math.min(5, remaining));
  }
  return async (movedParent) => {
    const installed = movedParent ? join(movedParent, basename(lock)) : lock;
    try {
      await unlink(join(installed, ownerName(owner)));
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    await removeEmpty(installed);
  };
}
