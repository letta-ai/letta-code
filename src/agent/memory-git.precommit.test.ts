import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PRE_COMMIT_HOOK_SCRIPT } from "@/agent/memory-git-hooks";

let tempDir: string;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

function git(args: string): string {
  return execSync(`git ${args}`, {
    cwd: tempDir,
    encoding: "utf-8",
    env: GIT_ENV,
  });
}

function writeAndStage(relativePath: string, content: string): void {
  const fullPath = join(tempDir, relativePath);
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf-8");
  execFileSync("git", ["add", "--", relativePath], {
    cwd: tempDir,
    env: GIT_ENV,
  });
}

function tryCommit(): { success: boolean; output: string } {
  try {
    const output = git('commit -m "test"');
    return { success: true, output };
  } catch (err) {
    const output =
      err instanceof Error
        ? (err as { stderr?: string }).stderr || err.message
        : String(err);
    return { success: false, output };
  }
}

const VALID_FM = "---\ndescription: Test block\n---\n\n";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "memgit-test-"));
  git("init");
  const hookPath = join(tempDir, ".git", "hooks", "pre-commit");
  writeFileSync(hookPath, PRE_COMMIT_HOOK_SCRIPT, { mode: 0o755 });
  writeFileSync(join(tempDir, ".gitkeep"), "");
  git("add .gitkeep");
  git('commit -m "init"');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("pre-commit hook: frontmatter required", () => {
  test("rejects files without frontmatter", () => {
    writeAndStage(
      "memory/system/human/prefs.md",
      "Just plain content\nno frontmatter here\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("missing frontmatter");
  });

  test("rejects unclosed frontmatter", () => {
    writeAndStage(
      "memory/system/broken.md",
      "---\ndescription: oops\n\nContent without closing ---\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("never closed");
  });
});

describe("pre-commit hook: read_only protection", () => {
  test("rejects modifying a read_only file", () => {
    const hookPath = join(tempDir, ".git", "hooks", "pre-commit");
    rmSync(hookPath);
    writeAndStage(
      "memory/system/skills.md",
      "---\ndescription: Skills\nread_only: true\n---\n\nOriginal.\n",
    );
    tryCommit();
    writeFileSync(hookPath, PRE_COMMIT_HOOK_SCRIPT, { mode: 0o755 });

    writeAndStage(
      "memory/system/skills.md",
      "---\ndescription: Skills\nread_only: true\n---\n\nModified.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("read_only and cannot be modified");
  });

  test("rejects agent adding read_only to new file", () => {
    writeAndStage(
      "memory/system/new.md",
      "---\ndescription: New block\nread_only: false\n---\n\nContent.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("protected field");
  });

  test("rejects agent changing read_only value", () => {
    const hookPath = join(tempDir, ".git", "hooks", "pre-commit");
    rmSync(hookPath);
    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\nread_only: false\n---\n\nContent.\n",
    );
    tryCommit();
    writeFileSync(hookPath, PRE_COMMIT_HOOK_SCRIPT, { mode: 0o755 });

    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\nread_only: true\n---\n\nContent.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("protected field");
  });

  test("allows modifying content of non-read_only file (with read_only preserved)", () => {
    const hookPath = join(tempDir, ".git", "hooks", "pre-commit");
    rmSync(hookPath);
    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\nread_only: false\n---\n\nOriginal.\n",
    );
    tryCommit();
    writeFileSync(hookPath, PRE_COMMIT_HOOK_SCRIPT, { mode: 0o755 });

    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\nread_only: false\n---\n\nUpdated.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(true);
  });

  test("rejects agent removing read_only field", () => {
    const hookPath = join(tempDir, ".git", "hooks", "pre-commit");
    rmSync(hookPath);
    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\nread_only: false\n---\n\nContent.\n",
    );
    tryCommit();
    writeFileSync(hookPath, PRE_COMMIT_HOOK_SCRIPT, { mode: 0o755 });

    writeAndStage(
      "memory/system/block.md",
      "---\ndescription: A block\n---\n\nContent.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("cannot be removed");
  });
});

describe("pre-commit hook: skill path guard", () => {
  test("rejects legacy flat skill file in nested memory layout", () => {
    writeAndStage(
      "memory/skills/slack-search.md",
      `${VALID_FM}Legacy flat skill file.\n`,
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("Use skills/<name>/SKILL.md");
  });

  test("allows canonical directory-based skill path", () => {
    writeAndStage("skills/slack-search/SKILL.md", "# Slack Search\n");
    const result = tryCommit();
    expect(result.success).toBe(true);
  });
});

describe("pre-commit hook: top-level layout (no memory/ prefix)", () => {
  test.skipIf(process.platform === "win32")(
    "validates a system filename with a stage-like prefix",
    () => {
      const path = "system/1:notes.md";
      writeAndStage(path, `${VALID_FM}Valid notes.\n`);
      expect(tryCommit().success).toBe(true);

      writeAndStage(path, "Invalid memory.\n");
      const invalid = tryCommit();
      expect(invalid.success).toBe(false);
      expect(invalid.output).toContain(`${path}: missing frontmatter`);
    },
  );

  test("validates frontmatter for system files without memory/ prefix", () => {
    writeAndStage(
      "system/human.md",
      "Just plain content\nno frontmatter here\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(false);
    expect(result.output).toContain("missing frontmatter");
  });

  test("skips SKILL.md files inside skill directories", () => {
    writeAndStage(
      "skills/my-skill/SKILL.md",
      "# My Skill\nNo frontmatter needed.\n",
    );
    const result = tryCommit();
    expect(result.success).toBe(true);
  });
});

describe("pre-commit hook: paths with spaces and non-ASCII", () => {
  test("validates staged files whose names contain spaces and quotes", () => {
    const fullPath = join(tempDir, "system", "User's Core Notes.md");
    mkdirSync(join(tempDir, "system"), { recursive: true });
    writeFileSync(fullPath, `${VALID_FM}Block content here.\n`, "utf-8");
    execSync(`git add -- "system/User's Core Notes.md"`, {
      cwd: tempDir,
      env: GIT_ENV,
    });
    const result = tryCommit();
    expect(result.output).not.toContain("could not read Git contents");
    expect(result.success).toBe(true);
  });

  test("validates and then commits a non-ASCII system path", () => {
    const path = "system/café notes.md";
    writeAndStage(path, "no frontmatter here\n");
    const invalid = tryCommit();
    expect(invalid.success).toBe(false);
    expect(invalid.output).toContain(`${path}: missing frontmatter`);

    writeAndStage(path, `${VALID_FM}Valid content.\n`);
    expect(tryCommit().success).toBe(true);
  });
});
