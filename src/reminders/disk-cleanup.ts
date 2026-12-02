import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { reportDiskCleanupIneffective } from "@/telemetry/sandbox-failure-reporting";
import { isActiveBackgroundOutputDir } from "@/tools/impl/process_manager";
import { debugLog } from "@/utils/debug";

const MINUTE_MS = 60_000;
const PACKAGE_CACHES = [
  ".npm/_cacache",
  ".cache/pip",
  ".cache/uv",
  ".cache/bun",
  ".cache/pnpm",
  ".bun/install/cache",
  ".local/share/pnpm/store",
];

export async function cleanSandboxDisk({
  threshold,
  usedFraction,
  root = "/root",
  tmp = "/tmp",
  nowMs,
  agentId,
  onIneffectiveCleanup = reportDiskCleanupIneffective,
  isActiveBackgroundDir = isActiveBackgroundOutputDir,
}: {
  threshold: number;
  usedFraction: () => Promise<number>;
  root?: string;
  tmp?: string;
  nowMs: number;
  agentId?: string;
  onIneffectiveCleanup?: typeof reportDiskCleanupIneffective;
  isActiveBackgroundDir?: (path: string) => boolean;
}): Promise<void> {
  let removed = 0;
  let failures = 0;

  async function remove(path: string) {
    try {
      const parent = dirname(path);
      if ((await realpath(parent)) !== parent) return;
      await rm(path, { recursive: true });
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failures++;
    }
  }

  async function prune(
    directory: string,
    cutoff: number,
    skip: (name: string, path: string) => boolean,
    stillNeeded?: () => Promise<boolean>,
  ) {
    if ((await realpath(directory).catch(() => null)) !== directory) return;
    const names = await readdir(directory).catch(() => []);
    const candidates = [];
    for (const name of names) {
      const path = join(directory, name);
      if (skip(name, path)) continue;
      const stat = await lstat(path).catch(() => null);
      if (stat && !stat.isSocket() && stat.mtimeMs < cutoff) {
        candidates.push({ path, mtimeMs: stat.mtimeMs });
      }
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const { path } of candidates) {
      if (stillNeeded && !(await stillNeeded())) break;
      await remove(path);
    }
  }

  const workspace = join(root, "workspace");
  try {
    for (const cache of PACKAGE_CACHES) {
      await remove(join(root, cache));
      await remove(join(workspace, cache));
    }

    await prune(
      join(root, "downloads"),
      nowMs - 15 * MINUTE_MS,
      (name) => name.startsWith("."),
      async () => (await usedFraction()) >= threshold - 0.15,
    );
    await prune(
      tmp,
      nowMs - 30 * MINUTE_MS,
      (name, path) =>
        name.startsWith(".") ||
        name.startsWith("letta-code.log") ||
        name.startsWith("letta-desktop") ||
        (name.startsWith("letta-background-") && isActiveBackgroundDir(path)),
    );

    const hidden = (name: string) => name.startsWith(".");
    await prune(workspace, nowMs - 15 * MINUTE_MS, hidden);
    let after = await usedFraction();
    if (after >= Math.min(0.9, threshold + 0.1)) {
      await prune(workspace, Infinity, hidden);
      after = await usedFraction();
    }
    if (after >= threshold)
      onIneffectiveCleanup({ usedFraction: after, agentId });
  } finally {
    debugLog(
      "disk-space",
      "Sandbox cleanup removed %d entries (%d removal failures)",
      removed,
      failures,
    );
  }
}
