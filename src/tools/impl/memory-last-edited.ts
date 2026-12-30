import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { filePolicyRules, isPathBlocked } from "@/permissions/org-file-policy";
import { execBounded } from "@/utils/bounded-process";

export async function latestMemoryMtime(
  path: string,
  signal: AbortSignal,
): Promise<number> {
  let latest = 0;
  const rules = filePolicyRules();
  const pending = [path];
  while (pending.length) {
    signal.throwIfAborted();
    const current = pending.pop() as string;
    if (isPathBlocked(current, rules)) continue;
    try {
      const info = await lstat(current);
      if (info.isFile()) latest = Math.max(latest, info.mtimeMs);
      if (info.isDirectory()) {
        for await (const entry of await opendir(current)) {
          signal.throwIfAborted();
          if (
            !entry.name.startsWith(".") &&
            (entry.isFile() || entry.isDirectory())
          )
            pending.push(join(current, entry.name));
        }
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  return latest;
}

export async function memoryEditTimes(
  dir: string,
  unseen: Set<string>,
  signal: AbortSignal,
): Promise<Map<string, number> | null> {
  const edited = new Map<string, number>();
  if (!unseen.size) return edited;
  const options = {
    cwd: dir,
    signal,
    timeoutMs: 5_000,
    maxBuffer: 64 * 1024 ** 2,
  };
  const records = async (
    args: string[],
    visit: (record: string) => boolean,
  ) => {
    let rest = "";
    await execBounded("git", args, {
      ...options,
      onStdout(chunk) {
        const parts = (rest + chunk).split("\0");
        rest = parts.pop() ?? "";
        if (rest.length > 128 * 1024)
          throw new Error("Git path exceeds the maximum record size");
        for (const part of parts) {
          if (!visit(part)) {
            rest = "";
            return false;
          }
        }
        return true;
      },
    });
    if (rest) visit(rest);
  };
  try {
    let commitTime = 0;
    let timestampNext = false;
    let firstPath = false;
    await records(
      ["log", "-z", "--format=%x00%ct", "--name-only", "--relative", "--", "."],
      (record) => {
        if (!record) {
          timestampNext = true;
        } else if (timestampNext) {
          commitTime = Number(record) * 1000;
          timestampNext = false;
          firstPath = true;
        } else {
          const path = firstPath ? record.slice(1) : record;
          firstPath = false;
          const child = path.split("/", 1)[0] ?? path;
          if (unseen.delete(child)) edited.set(child, commitTime);
        }
        return unseen.size > 0;
      },
    );
    const { stdout } = await execBounded(
      "git",
      ["rev-parse", "--show-prefix"],
      options,
    );
    const prefix = stdout.trim();
    const dirty: string[] = [];
    let renameSource = false;
    await records(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
      (record) => {
        if (renameSource) {
          renameSource = false;
          return true;
        }
        renameSource = /[RC]/.test(record.slice(0, 2));
        const path = record.slice(3);
        if (path.length > prefix.length && path.startsWith(prefix))
          dirty.push(path.slice(prefix.length));
        return true;
      },
    );
    for (const path of dirty) {
      const child = path.split("/", 1)[0] ?? path;
      const mtime = await latestMemoryMtime(join(dir, path), signal);
      if (mtime > (edited.get(child) ?? 0)) edited.set(child, mtime);
    }
    return edited;
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export function memoryEditDate(time: number): string {
  return time > 0 ? new Date(time).toISOString().slice(0, 10) : "";
}

export async function memoryLineDates(
  root: string,
  relPath: string,
  mtime: number,
  maxLines: number,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    const { stdout } = await execBounded(
      "git",
      ["blame", "--line-porcelain", "-L", `1,${maxLines}`, "--", relPath],
      { cwd: root, signal, timeoutMs: 2500, maxBuffer: 4 * 1024 ** 2 },
    );
    const dates: string[] = [];
    let uncommitted = false;
    for (const line of stdout.split("\n")) {
      if (/^0{40,} /.test(line)) uncommitted = true;
      if (line.startsWith("committer-time ")) {
        const time = uncommitted
          ? mtime
          : Number(line.slice("committer-time ".length)) * 1000;
        dates.push(memoryEditDate(time));
        uncommitted = false;
      }
    }
    return dates;
  } catch {
    signal.throwIfAborted();
    return [];
  }
}
