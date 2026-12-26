import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { readFileSync } from "@/utils/fs";

export function readPolicy<T>(
  file: string,
  parse: (value: unknown) => T[] | null,
  name: string,
): T[] | undefined {
  try {
    const entries = parse(JSON.parse(readFileSync(file)));
    if (!entries) throw new Error(`Invalid organization ${name} policy`);
    return entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

let writes = Promise.resolve();

export function persistPolicy(
  file: string,
  entries: readonly unknown[],
  legacy?: string,
): Promise<void> {
  writes = writes
    .catch(() => {})
    .then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}`;
      try {
        await writeFile(temp, JSON.stringify(entries), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temp, file);
        if (legacy) await rm(legacy, { force: true });
      } finally {
        await rm(temp, { force: true });
      }
    });
  return writes;
}
