import { writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "@/utils/rename-sync-with-retry";
import type { InterruptedTurnRecord } from "./interrupted-turn-types";

export function writeInterruptedTurnRecordFile(
  temporary: string,
  destination: string,
  directory: string,
  record: InterruptedTurnRecord,
  syncDirectory: (directory: string) => void,
): void {
  writeFileSync(temporary, JSON.stringify(record), {
    mode: 0o600,
    flush: true,
  });
  renameSyncWithRetry(temporary, destination);
  syncDirectory(directory);
}

export { defaultInterruptedTurnDirectory } from "@/websocket/listener/state/turn-directories";
