import { createHash, randomUUID } from "node:crypto";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { inputDispositionPersistentPath } from "@/websocket/listener/input-disposition-path";

export function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function installExclusive(
  source: string,
  target: string,
): Promise<boolean> {
  let installed = true;
  try {
    await link(source, target);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    installed = false;
  }
  await syncPublication(target);
  return installed;
}

export async function replaceFile(
  source: string,
  target: string,
  platform = process.platform,
  move: (source: string, target: string) => Promise<void> = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await move(source, target);
      break;
    } catch (error) {
      if (
        platform !== "win32" ||
        attempt >= 7 ||
        !["EPERM", "EBUSY", "EACCES"].includes(
          (error as NodeJS.ErrnoException)?.code ?? "",
        )
      )
        throw error;
      await delay(10 * 2 ** attempt);
    }
  }
  await syncPublication(target);
}

async function syncPublication(target: string): Promise<void> {
  if (process.platform !== "win32") return syncDirectory(dirname(target));
  const file = await open(target, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function durableDirectory(path: string): Promise<void> {
  const first = await mkdir(path, { recursive: true, mode: 0o700 });
  if (first) {
    let current = path;
    for (;;) {
      await syncDirectory(dirname(current));
      if (current === first || current === dirname(current)) break;
      current = dirname(current);
    }
  }
}

export async function listenerJournalDirectory(
  root: string,
  serverUrl: string,
): Promise<string> {
  await durableDirectory(root);
  const directory = join(
    dirname(inputDispositionPersistentPath(serverUrl, await realpath(root))),
    "listener-journal",
  );
  await durableDirectory(directory);
  return directory;
}

export async function publishExclusive(
  path: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const temporary = join(dirname(path), `.pending-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return await installExclusive(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function optionalBytes(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function retryOnFull<T>(
  release: ((error: unknown) => Promise<boolean>) | undefined,
  task: () => Promise<T>,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!hasCode(error, "ENOSPC") || !(await release?.(error))) throw error;
    return task();
  }
}

export async function writeAt(
  handle: FileHandle,
  bytes: Buffer,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.length - offset,
      position + offset,
    );
    if (bytesWritten <= 0) throw new Error("Journal write made no progress");
    offset += bytesWritten;
  }
}

export async function appendCommit(
  file: FileHandle,
  offset: number,
  commit: Buffer,
): Promise<number> {
  await writeAt(file, commit, offset);
  await file.sync();
  return offset + commit.length;
}

export async function readAt(
  handle: FileHandle,
  size: number,
  position: number,
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const result = await handle.read(
      bytes,
      offset,
      size - offset,
      position + offset,
    );
    if (!result.bytesRead) break;
    offset += result.bytesRead;
  }
  return bytes.subarray(0, offset);
}

export async function redirtyFilePrefix(
  file: FileHandle,
  end: number,
): Promise<void> {
  for (let offset = 0; offset < end; ) {
    const size = Math.min(256 * 1024, end - offset);
    const bytes = await readAt(file, size, offset);
    if (bytes.length !== size)
      throw new Error("Journal changed during recovery");
    await writeAt(file, bytes, offset);
    offset += size;
  }
  await file.sync();
}

export function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
