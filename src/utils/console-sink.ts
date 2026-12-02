import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "node:util";

const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

export function defaultConsoleLogPath(): string {
  const root = process.env.LETTA_CONFIG_DIR ?? join(homedir(), ".letta");
  return join(root, "logs", "tui-console.log");
}

export function installConsoleSink(
  path = defaultConsoleLogPath(),
  target: Pick<Console, (typeof METHODS)[number]> = console,
): () => void {
  let ready = false;
  const write = (level: string, args: unknown[]) => {
    try {
      if (!ready) {
        mkdirSync(dirname(path), { recursive: true });
        ready = true;
      }
      appendFileSync(
        path,
        `${new Date().toISOString()} ${level} ${format(...args)}\n`,
      );
    } catch {}
  };
  const originals = METHODS.map((method) => [method, target[method]] as const);
  for (const method of METHODS)
    target[method] = (...args: unknown[]) => write(method, args);
  const stderrWrite = process.stderr.write;
  const ownsStderr = target === console;
  if (ownsStderr)
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      write("stderr", [
        typeof chunk === "string" ? chunk.trimEnd() : String(chunk).trimEnd(),
      ]);
      const callback = rest.find((value) => typeof value === "function");
      if (typeof callback === "function") callback();
      return true;
    }) as typeof process.stderr.write;
  return () => {
    for (const [method, original] of originals) target[method] = original;
    if (ownsStderr) process.stderr.write = stderrWrite;
  };
}
