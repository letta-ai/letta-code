import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalGitConfig, setLocalGitConfig } from "@/agent/memory-git";

describe("concurrent local git config mutations", () => {
  test("all writes land when issued concurrently against one repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "letta-config-lock-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: dir });

      const keys = Array.from({ length: 12 }, (_, i) => `letta.probe${i}`);
      await Promise.all(
        keys.map((key, i) => setLocalGitConfig(dir, key, `value-${i}`)),
      );

      for (const [i, key] of keys.entries()) {
        expect(await getLocalGitConfig(dir, key)).toBe(`value-${i}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing write does not cancel writes queued behind it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "letta-config-lock-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: dir });

      const results = await Promise.allSettled([
        setLocalGitConfig(dir, "not-a-section", "x"),
        setLocalGitConfig(dir, "letta.after", "survived"),
      ]);

      expect(results[0].status).toBe("rejected");
      expect(results[1].status).toBe("fulfilled");
      expect(await getLocalGitConfig(dir, "letta.after")).toBe("survived");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
