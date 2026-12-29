import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getConversationId } from "@/agent/context";
import { SANDBOX_SCRATCH_DIR_ENV } from "@/sandbox/spec";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { resolveGlobalConfigDir } from "@/utils/settings-path";

export const OVERFLOW_CONFIG = {
  ENABLED: process.env.LETTA_TOOL_OVERFLOW_TO_FILE?.toLowerCase() !== "false",
  MIDDLE_TRUNCATE:
    process.env.LETTA_TOOL_MIDDLE_TRUNCATE?.toLowerCase() !== "false",
} as const;

export function getOverflowDirectory(
  workingDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const scratchDir = env[SANDBOX_SCRATCH_DIR_ENV]?.trim();
  if (scratchDir) {
    return path.join(scratchDir, "agent-tools");
  }

  const configDir = resolveGlobalConfigDir(env);

  const normalizedPath = path.normalize(workingDirectory);
  const sanitizedPath = normalizedPath
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "_")
    .replace(/\s+/g, "_");

  const overflowDir = path.join(
    configDir,
    "projects",
    sanitizedPath,
    "agent-tools",
  );

  return overflowDir;
}

export function ensureOverflowDirectory(workingDirectory: string): string {
  const root = getOverflowDirectory(workingDirectory);
  const id = getConversationId();
  const scope =
    !id || /^[a-zA-Z0-9_-]{1,128}$/.test(id)
      ? id
      : `~${createHash("sha256").update(id).digest("hex")}`;
  const overflowDir = scope ? path.join(root, scope) : root;

  if (!fs.existsSync(overflowDir)) {
    fs.mkdirSync(overflowDir, { recursive: true });
  }

  return overflowDir;
}

export function writeOverflowFile(
  content: string,
  workingDirectory: string,
  toolName?: string,
  secrets: Readonly<Record<string, string>> = {},
): string {
  const overflowDir = ensureOverflowDirectory(workingDirectory);

  const tool =
    toolName?.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128) || "output";
  const filePath = path.join(
    overflowDir,
    `${tool.toLowerCase()}-${randomUUID()}.txt`,
  );
  content = `[${new Date().toISOString()}] ${tool}\n${content}`;
  fs.writeFileSync(filePath, scrubSecretsFromString(content, secrets), "utf-8");

  return filePath;
}

async function scanOverflowDirectory(directory: string, cutoff?: number) {
  let fileCount = 0;
  let totalSize = 0;
  let deleted = 0;

  async function scan(dir: string, root: boolean): Promise<boolean> {
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) return false;
      for (const entry of await fs.promises.readdir(dir, {
        withFileTypes: true,
      })) {
        const file = path.join(dir, entry.name);
        if (root && entry.isDirectory()) {
          await scan(file, false);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".txt")) continue;
        try {
          const stats = await fs.promises.lstat(file);
          if (!stats.isFile()) continue;
          if (cutoff !== undefined && stats.mtimeMs < cutoff) {
            await fs.promises.unlink(file);
            deleted++;
          } else {
            fileCount++;
            totalSize += stats.size;
          }
        } catch {}
      }
      return true;
    } catch {
      return false;
    }
  }

  const exists = await scan(directory, true);
  return { directory, exists, fileCount, totalSize, deleted };
}

export async function cleanupOldOverflowFiles(
  workingDirectory: string,
  maxAgeMs = 24 * 60 * 60 * 1000,
): Promise<number> {
  const { deleted } = await scanOverflowDirectory(
    getOverflowDirectory(workingDirectory),
    Date.now() - maxAgeMs,
  );
  return deleted;
}

export async function getOverflowStats(workingDirectory: string) {
  const { directory, exists, fileCount, totalSize } =
    await scanOverflowDirectory(getOverflowDirectory(workingDirectory));
  return { directory, exists, fileCount, totalSize };
}

export function startOverflowCleanup(
  getWorkingDirectories: () => Iterable<string>,
) {
  const sweep = async () => {
    const seen = new Set<string>();
    for (const cwd of getWorkingDirectories()) {
      const directory = getOverflowDirectory(cwd);
      if (seen.has(directory)) continue;
      seen.add(directory);
      await cleanupOldOverflowFiles(cwd);
    }
  };
  const run = () => void sweep().catch(() => {});
  run();
  const timer = setInterval(run, 4 * 60 * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
