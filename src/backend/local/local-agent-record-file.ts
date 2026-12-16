import { randomUUID } from "node:crypto";
import {
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import { readJsonFile } from "./local-transcript";

export function writeFileAtomic(path: string, contents: string): void {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, contents, { flag: "wx" });
    renameSyncWithRetry(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export function readAgentRecordFiles(
  agentsDir: string,
): Array<{ mtimeMs: number; raw: unknown }> {
  const records: Array<{ mtimeMs: number; raw: unknown }> = [];
  for (const file of readdirSync(agentsDir)) {
    if (!file.endsWith(".json") || file.startsWith("._")) continue;
    const filePath = join(agentsDir, file);
    try {
      const mtimeMs = statSync(filePath).mtimeMs;
      records.push({ mtimeMs, raw: readJsonFile<unknown>(filePath) });
    } catch (error) {
      quarantineUnreadableAgentRecord(filePath, error);
    }
  }
  return records;
}

export function listAgentRecordIds(storageDir?: string): string[] {
  if (!storageDir) return [];
  let files: string[];
  try {
    files = readdirSync(join(storageDir, "agents"));
  } catch {
    return [];
  }
  return files
    .filter((file) => file.endsWith(".json") && !file.startsWith("._"))
    .map((file) =>
      Buffer.from(file.slice(0, -5), "base64url").toString("utf8"),
    );
}

function quarantineUnreadableAgentRecord(filePath: string, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  const quarantinePath = `${filePath}.corrupt`;
  try {
    renameSync(filePath, quarantinePath);
    console.warn(
      `[local-store] Skipped unreadable agent record ${filePath} (${reason}); moved it to ${quarantinePath}`,
    );
  } catch {
    console.warn(
      `[local-store] Skipped unreadable agent record ${filePath} (${reason})`,
    );
  }
}
