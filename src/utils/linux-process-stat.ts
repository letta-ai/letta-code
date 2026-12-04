import { readFile } from "node:fs/promises";

export function parseLinuxProcessStat(raw: string) {
  const end = raw.lastIndexOf(")");
  if (end < 0) return null;
  const fields = raw
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const startTicks = fields[19];
  if (!startTicks) return null;
  return { startTicks, dead: ["Z", "X", "x"].includes(fields[0] ?? "") };
}

export async function readLinuxProcessStat(pid: number) {
  if (process.platform !== "linux") return null;
  return readFile(`/proc/${pid}/stat`, "utf8").then(
    parseLinuxProcessStat,
    () => null,
  );
}
