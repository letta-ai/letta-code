import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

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

const moveWriteThrough = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class JournalFiles { [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)] private static extern bool MoveFileExW(string source, string target, uint flags); public static int Publish(string source, string target) { return MoveFileExW(source, target, 8) ? 0 : Marshal.GetLastWin32Error(); } }'
$code = [JournalFiles]::Publish($env:LETTA_JOURNAL_SOURCE, $env:LETTA_JOURNAL_TARGET)
if ($code -eq 0) { exit 0 }
if ($code -eq 80 -or $code -eq 183) { exit 17 }
throw [ComponentModel.Win32Exception]::new($code)
`;

async function moveExclusiveWindows(
  source: string,
  target: string,
): Promise<boolean> {
  try {
    await promisify(execFile)(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", moveWriteThrough],
      {
        windowsHide: true,
        env: {
          ...process.env,
          LETTA_JOURNAL_SOURCE: source,
          LETTA_JOURNAL_TARGET: target,
        },
      },
    );
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 17) return false;
    throw error;
  }
}

async function durableWindowsDirectory(path: string): Promise<void> {
  try {
    if ((await stat(path)).isDirectory()) return;
    throw new Error("Journal directory path is occupied");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  const parent = dirname(path);
  if (parent === path) throw new Error("Journal volume is unavailable");
  await durableWindowsDirectory(parent);
  const temp = join(parent, `.pending-${randomUUID()}`);
  await mkdir(temp);
  try {
    await moveExclusiveWindows(temp, path);
    if (!(await stat(path)).isDirectory())
      throw new Error("Journal directory was not installed");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function installExclusive(
  source: string,
  target: string,
): Promise<boolean> {
  if (process.platform === "win32") return moveExclusiveWindows(source, target);
  let installed = true;
  try {
    await link(source, target);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    installed = false;
  }
  await syncDirectory(dirname(target));
  return installed;
}

export async function durableDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return durableWindowsDirectory(path);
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

export function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
