import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";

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
