import { readFile } from "node:fs/promises";
import { join } from "node:path";

function matches(tool, key, value) {
  return tool === "bench_echo"
    ? value === key
    : JSON.stringify(value)?.includes("bench-fixture.txt");
}

export class ToolResults {
  background = new Map();

  constructor(outputDir, errors) {
    this.outputDir = outputDir;
    this.errors = errors;
  }

  observe(scope, key, tool, result) {
    const value = result?.tool_return;
    if (result?.status === "success") {
      if (matches(tool, key, value)) return;
      const receipt =
        typeof value === "string" &&
        /^Tool ([^\n]+) is still running with task ID: (external_[a-f0-9-]{36})\r?\nOutput file: ([^\r\n]+)\r?\n/.exec(
          value,
        );
      if (receipt && receipt[1] === tool && this.outputDir) {
        const id = receipt[2];
        const path = join(this.outputDir, `${id}.log`);
        if (path === receipt[3]) {
          const previous = this.background.get(id);
          if (!previous) {
            this.background.set(id, {
              id,
              scope,
              key,
              tool,
              receiptMs: performance.now(),
            });
          } else if (
            previous.key !== key ||
            previous.tool !== tool ||
            previous.scope.agent_id !== scope.agent_id ||
            previous.scope.conversation_id !== scope.conversation_id
          ) {
            this.errors.push(`Conflicting background task ${id}`);
          }
          return;
        }
      }
    }
    this.errors.push(
      `Invalid ${tool} result for ${key}: ${JSON.stringify(result)?.slice(0, 360) ?? "missing"}`,
    );
  }

  async settled() {
    let ready = true;
    for (const task of this.background.values()) {
      if (task.verifiedMs !== undefined) continue;
      const file = join(this.outputDir, `${task.id}.log`);
      const data = await readFile(file, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (!data.endsWith("\n")) {
        ready = false;
        continue;
      }
      task.verifiedMs = performance.now();
      if (!matches(task.tool, task.key, data.trimEnd()))
        this.errors.push(
          `Invalid background ${task.tool} result for ${task.key}: ${data.slice(0, 360)}`,
        );
    }
    return ready;
  }
}
