import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { holdProcessDeadline } from "@/test-utils/process-deadline";
import { initGitRepo } from "@/test-utils/temp-git-repo";
import { validateMemoryConstraintsHead } from "./memory-constraints-audit";

describe("committed MemFS constraints audit", () => {
  let repo = "";

  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  test("validates HEAD without reading uncommitted working-tree changes", async () => {
    repo = mkdtempSync(join(tmpdir(), "memfs-head-audit-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, "persona.md"),
      "---\nname: Persona\ndescription: Identity\n---\nCommitted.\n",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "valid memory"], { cwd: repo });
    mkdirSync(join(repo, "unindexed"));
    writeFileSync(join(repo, "unindexed", "notes.md"), "working only\n");
    execFileSync("git", ["add", "unindexed/notes.md"], { cwd: repo });

    expect(await validateMemoryConstraintsHead(repo)).toEqual({
      valid: true,
      output: "",
    });
    expect(
      execFileSync("git", ["diff", "--cached", "--name-only"], {
        cwd: repo,
        encoding: "utf8",
      }).trim(),
    ).toBe("unindexed/notes.md");
  });

  test("requires the requested memory checkout and accepts its linked worktrees", async () => {
    repo = mkdtempSync(join(tmpdir(), "memory-checkouts-"));
    const checkout = join(repo, "checkout");
    const nested = join(checkout, "memory");
    const linked = join(repo, "linked");
    mkdirSync(checkout);
    const { git } = initGitRepo(checkout);
    git("commit", "--allow-empty", "-qm", "initial");
    mkdirSync(nested);
    git("worktree", "add", "--quiet", "--detach", linked, "HEAD");
    expect((await validateMemoryConstraintsHead(nested)).valid).toBe(false);
    expect(await validateMemoryConstraintsHead(linked)).toEqual({
      valid: true,
      output: "",
    });
  });

  test("reports structural and budget failures already committed at HEAD", async () => {
    repo = mkdtempSync(join(tmpdir(), "memfs-invalid-head-audit-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    mkdirSync(join(repo, "unindexed"));
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(join(repo, "unindexed", "notes.md"), "n".repeat(20_001));
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "invalid memory"], { cwd: repo });

    const result = await validateMemoryConstraintsHead(repo);
    expect(result.valid).toBe(false);
    expect(result.output).toStartWith("Memory constraints failed:");
    expect(result.output).not.toContain("staged changes are still present");
    expect(result.output).toContain(
      "unindexed/notes.md: missing required index unindexed/MEMORY.md",
    );
    expect(result.output).toContain(
      "unindexed/notes.md: 20001 characters exceeds 20000",
    );
  });

  test("keeps the persistent v2 policy when a revision deletes MEMORY.md", async () => {
    repo = mkdtempSync(join(tmpdir(), "memfs-deleted-root-audit-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, ".git", "letta-memory-layout-policy"),
      "root-marker",
    );
    execFileSync("git", ["add", "MEMORY.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "initial memory"], { cwd: repo });
    execFileSync("git", ["rm", "-q", "MEMORY.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "delete root marker"], { cwd: repo });

    const result = await validateMemoryConstraintsHead(repo);
    expect(result.valid).toBe(false);
    expect(result.output).toContain(
      "MEMORY.md: root memory index is required for MemFS v2",
    );
  });

  test("validates without a node binary on PATH", async () => {
    repo = mkdtempSync(join(tmpdir(), "memfs-no-node-audit-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    writeFileSync(join(repo, "MEMORY.md"), "# Memory\n");
    writeFileSync(
      join(repo, "persona.md"),
      "---\nname: Persona\ndescription: Identity\n---\nCommitted.\n",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "valid memory"], { cwd: repo });

    const nodeName = process.platform === "win32" ? "node.exe" : "node";
    const pathWithoutNode = (process.env.PATH ?? "")
      .split(delimiter)
      .filter((dir) => dir && !existsSync(join(dir, nodeName)))
      .join(delimiter);
    const originalPath = process.env.PATH;
    process.env.PATH = pathWithoutNode;
    try {
      expect(await validateMemoryConstraintsHead(repo)).toEqual({
        valid: true,
        output: "",
      });
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test("keeps legacy validation before a repository enters v2", async () => {
    repo = mkdtempSync(join(tmpdir(), "memfs-legacy-audit-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test Agent"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    writeFileSync(
      join(repo, ".git", "letta-memory-layout-policy"),
      "root-marker",
    );
    writeFileSync(join(repo, "system.md"), "legacy memory\n");
    execFileSync("git", ["add", "system.md"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "legacy memory"], { cwd: repo });

    expect(await validateMemoryConstraintsHead(repo)).toEqual({
      valid: true,
      output: "",
    });
  });

  test("a stuck validator releases its index and process while a neighboring audit succeeds", async () => {
    repo = mkdtempSync(join(tmpdir(), "memory-audits-"));
    const slow = join(repo, "slow");
    const neighbor = join(repo, "neighbor");
    for (const cwd of [slow, neighbor]) {
      execFileSync("git", ["init", "--quiet", cwd]);
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "-qm",
          "initial",
        ],
        { cwd },
      );
    }
    const slowTarget = ".slow-validator-target";
    await fs.writeFile(join(slow, slowTarget), "");
    const marker = join(slow, "running");
    const write = fs.writeFile;
    const instrument = spyOn(fs, "writeFile").mockImplementation(
      async (file, contents, options) => {
        if (
          typeof contents === "string" &&
          String(file).endsWith("validator.cjs")
        ) {
          contents = `const fs = require("node:fs");
        if (fs.existsSync(${JSON.stringify(slowTarget)})) {
          fs.writeFileSync(${JSON.stringify(marker)} + ".tmp", JSON.stringify([process.pid, __filename]));
          fs.renameSync(${JSON.stringify(marker)} + ".tmp", ${JSON.stringify(marker)});
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
${contents}`;
        }
        return write(file, contents, options);
      },
    );
    let finished = false;
    const timeoutMs = 60_001;
    const deadline = holdProcessDeadline(timeoutMs);
    const pending = validateMemoryConstraintsHead(slow, timeoutMs).finally(
      () => {
        finished = true;
      },
    );
    try {
      while (!existsSync(marker) && !finished) await Bun.sleep(5);
      expect(
        existsSync(marker),
        "Stuck validator did not write its marker",
      ).toBe(true);
      const [pid, validator]: [number, string] = JSON.parse(
        await fs.readFile(marker, "utf8"),
      );
      expect(await validateMemoryConstraintsHead(neighbor)).toEqual({
        valid: true,
        output: "",
      });
      expect(finished).toBe(false);
      deadline.expire();
      const result = await pending;
      expect(result.valid).toBe(false);
      expect(result.output).toContain("ETIMEDOUT");
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(validator)).toBe(false);
    } finally {
      deadline.restore();
      instrument.mockRestore();
      await pending;
    }
  }, 30_000);
});
