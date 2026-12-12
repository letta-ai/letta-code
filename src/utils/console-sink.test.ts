import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installConsoleSink } from "@/utils/console-sink";

test("console output goes to the log file while installed and is restored after", () => {
  const dir = mkdtempSync(join(tmpdir(), "tui-console-"));
  const seen: string[] = [];
  const record = (...args: unknown[]) => {
    seen.push(args.join(" "));
  };
  const target = {
    log: record,
    info: record,
    warn: record,
    error: record,
    debug: record,
    trace: record,
  };
  try {
    const path = join(dir, "nested", "console.log");
    const restore = installConsoleSink(path, target);
    target.log("listener %s", "connected");
    target.error(new Error("socket closed"));
    expect(seen).toEqual([]);
    restore();
    target.warn("visible again");
    expect(seen).toEqual(["visible again"]);
    const written = readFileSync(path, "utf8");
    expect(written).toContain("log listener connected");
    expect(written).toContain("error Error: socket closed");
    expect(written).not.toContain("visible again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
