import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as processRunner from "@/utils/bounded-process";
import { buildSessionContext } from "./session-context";

test("bursting listener contexts share one Git snapshot per checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "session-context-"));
  const left = join(root, "left");
  const right = join(root, "right");
  const calls = spyOn(processRunner, "execBounded");
  const context = (cwd: string) =>
    buildSessionContext({ source: "listen", cwd });
  try {
    execFileSync("git", ["init", "-q", "-b", "first", left]);
    execFileSync("git", ["init", "-q", "-b", "neighbor", right]);
    const contexts = await Promise.all(
      Array.from({ length: 12 }, () => context(left)),
    );
    expect(contexts.every((value) => value.includes("(branch: first)"))).toBe(
      true,
    );
    await context(left);
    expect(await context(right)).toContain("(branch: neighbor)");
    const roots = calls.mock.calls
      .filter(([, args]) => args[0] === "rev-parse")
      .map(([, , opts]) => opts.cwd);
    expect(roots).toEqual([left, right]);
  } finally {
    calls.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
