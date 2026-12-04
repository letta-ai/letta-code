import type { Stats } from "node:fs";
import { lstat, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";

type Reserve =
  | { path: string; notify: () => void; cancelCreation?: never }
  | {
      cancelCreation: () => void;
      update: (sample: {
        path: string;
        totalBytes: number;
        availableBytes: number;
      }) => Promise<boolean>;
    };

async function nearestExisting(path: string): Promise<Stats> {
  for (let candidate = path; ; candidate = dirname(candidate)) {
    try {
      return await stat(candidate);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        dirname(candidate) === candidate
      )
        throw error;
    }
  }
}

export async function releaseReserveOnFull(
  reserve: Reserve | null,
  path: string,
  error: unknown,
): Promise<boolean> {
  if (
    !reserve ||
    !isManagedCloudRuntime() ||
    (error as NodeJS.ErrnoException | null)?.code !== "ENOSPC"
  )
    return false;
  if (reserve.cancelCreation)
    return reserve.update({ path, totalBytes: 1, availableBytes: 0 });
  try {
    const [target, file] = await Promise.all([
      nearestExisting(path),
      lstat(reserve.path),
    ]);
    if (target.dev !== file.dev || !file.isFile() || file.nlink !== 1)
      return false;
    await unlink(reserve.path);
    try {
      reserve.notify();
    } catch {}
    return true;
  } catch {
    return false;
  }
}
