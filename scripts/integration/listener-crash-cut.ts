import { writeSync } from "node:fs";

export function killAtListenerCut(point: string): never {
  writeSync(1, `listener cut ${point}\n`);
  process.kill(process.pid, "SIGKILL");
  throw new Error("Process survived listener cut");
}
