import { appendFile, mkdir, readFile, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import type { BudgetState } from "./repl-budget";
import type { ReplWorkerState } from "./repl-worker";

type Entry =
  | { kind: "cell"; index: number; codeHash: string }
  | { kind: "outcome"; index: number; success: boolean; durationMs: number }
  | { kind: "worker"; worker: ReplWorkerState }
  | { kind: "budget"; budget: BudgetState }
  | { kind: "reset" };

export class ReplJournal {
  readonly path: string;
  private pending = Promise.resolve();

  constructor(key: string) {
    if (!key || key === "." || key === "..")
      throw new Error("Invalid Repl session key.");
    this.path = join(
      resolveGlobalConfigDir(),
      "repl",
      "sessions",
      encodeURIComponent(key),
      "journal.jsonl",
    );
  }

  async load() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const data = await readFile(this.path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return Buffer.alloc(0);
      },
    );
    const end = data.lastIndexOf(10) + 1;
    if (end !== data.length) await truncate(this.path, end);
    const workers = new Map<string, ReplWorkerState>();
    let cellIndex = 0;
    let budget: BudgetState | undefined;
    for (const line of data.toString("utf8", 0, end).split("\n")) {
      if (!line) continue;
      const entry: Entry = JSON.parse(line);
      switch (entry.kind) {
        case "reset":
          workers.clear();
          budget = undefined;
          cellIndex = 0;
          break;
        case "cell":
          cellIndex = entry.index;
          break;
        case "worker":
          workers.set(entry.worker.id, entry.worker);
          break;
        case "budget":
          budget = entry.budget;
          break;
      }
    }
    return { workers, cellIndex, budget };
  }

  append(entry: Entry) {
    const line = `${JSON.stringify(entry)}\n`;
    this.pending = this.pending.then(() =>
      appendFile(this.path, line, { mode: 0o600 }),
    );
    void this.pending.catch(() => {});
  }

  flush() {
    return this.pending;
  }
}
