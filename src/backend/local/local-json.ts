import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";

export function writeLocalJson(path: string, value: unknown): string {
  const json = `${JSON.stringify(value, null, 2)}\n`;
  const temporary = join(dirname(path), `${randomUUID()}.tmp`);
  let written = false;
  try {
    writeFileSync(temporary, json, { flag: "wx", mode: 0o600 });
    written = true;
    renameSyncWithRetry(temporary, path);
  } catch (error) {
    if (written || (error as NodeJS.ErrnoException).code !== "EEXIST") {
      try {
        rmSync(temporary, { force: true });
      } catch {}
    }
    throw error;
  }
  return json;
}
