import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLocalMemfsGitConfig } from "@/agent/memory-git";
import { getShellEnv } from "@/tools/impl/shell-env";

const TRACKED_ENV_KEYS = [
  "AGENT_ID",
  "LETTA_AGENT_ID",
  "AGENT_NAME",
  "LETTA_SUBAGENT_LAUNCH_PROFILE",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

let savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

beforeEach(() => {
  savedEnv = {};
  for (const key of TRACKED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("memory git commit identity", () => {
  test("primary agent shell env does not inject GIT_AUTHOR_* so user repo commits keep user config", () => {
    process.env.AGENT_ID = "agent-primary-123";
    process.env.AGENT_NAME = "Primary Agent";

    const shellEnv = getShellEnv();
    expect(shellEnv.GIT_AUTHOR_NAME).toBeUndefined();
    expect(shellEnv.GIT_AUTHOR_EMAIL).toBeUndefined();
    expect(shellEnv.GIT_COMMITTER_NAME).toBeUndefined();
    expect(shellEnv.GIT_COMMITTER_EMAIL).toBeUndefined();

    const repoDir = createTempDir("user-repo-identity-");
    const emptyGlobalConfig = join(repoDir, "empty.gitconfig");
    writeFileSync(emptyGlobalConfig, "", "utf8");
    const gitEnv: NodeJS.ProcessEnv = {
      ...shellEnv,
      GIT_CONFIG_GLOBAL: emptyGlobalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    runGit(repoDir, ["init", "-b", "main"], gitEnv);
    runGit(repoDir, ["config", "user.name", "Human Developer"], gitEnv);
    runGit(repoDir, ["config", "user.email", "human@example.com"], gitEnv);
    writeFileSync(join(repoDir, "code.ts"), "export const x = 1;\n", "utf8");
    runGit(repoDir, ["add", "code.ts"], gitEnv);
    runGit(repoDir, ["commit", "-m", "feat: user commit"], gitEnv);

    expect(runGit(repoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      "Human Developer <human@example.com>",
    );
  });

  test("memory-subagent shell env injects agent git identity and allows explicit --author overrides", () => {
    process.env.AGENT_ID = "agent-worker-456";
    process.env.AGENT_NAME = "Memory Worker";
    process.env.LETTA_SUBAGENT_LAUNCH_PROFILE = "memory-subagent";

    const shellEnv = getShellEnv();
    expect(shellEnv.GIT_AUTHOR_NAME).toBe("Memory Worker");
    expect(shellEnv.GIT_AUTHOR_EMAIL).toBe("agent-worker-456@letta.com");
    expect(shellEnv.GIT_COMMITTER_NAME).toBe("Memory Worker");
    expect(shellEnv.GIT_COMMITTER_EMAIL).toBe("agent-worker-456@letta.com");

    const repoDir = createTempDir("memory-subagent-identity-");
    const emptyGlobalConfig = join(repoDir, "empty.gitconfig");
    writeFileSync(emptyGlobalConfig, "", "utf8");
    const gitEnv: NodeJS.ProcessEnv = {
      ...shellEnv,
      GIT_CONFIG_GLOBAL: emptyGlobalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    runGit(repoDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(repoDir, "note.md"), "hello\n", "utf8");
    runGit(repoDir, ["add", "note.md"], gitEnv);
    runGit(repoDir, ["commit", "-m", "chore: direct memory commit"], gitEnv);
    expect(runGit(repoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      "Memory Worker <agent-worker-456@letta.com>",
    );

    writeFileSync(join(repoDir, "note.md"), "updated\n", "utf8");
    runGit(repoDir, ["add", "note.md"], gitEnv);
    runGit(
      repoDir,
      [
        "commit",
        "--author=Reflection Subagent <child-789@letta.com>",
        "-m",
        "chore(reflection): update note",
      ],
      gitEnv,
    );
    expect(runGit(repoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      "Reflection Subagent <child-789@letta.com>",
    );
  });

  test("ensureLocalMemfsGitConfig lets direct commits succeed without --author or global git config", async () => {
    const repoDir = createTempDir("memfs-local-identity-");
    const emptyGlobalConfig = join(repoDir, "empty.gitconfig");
    writeFileSync(emptyGlobalConfig, "", "utf8");
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyGlobalConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    runGit(repoDir, ["init", "-b", "main"], gitEnv);
    await ensureLocalMemfsGitConfig(repoDir, "agent-local-999");

    writeFileSync(join(repoDir, "persona.md"), "notes\n", "utf8");
    runGit(repoDir, ["add", "persona.md"], gitEnv);
    runGit(repoDir, ["commit", "-m", "chore: update memory"], gitEnv);

    expect(runGit(repoDir, ["log", "-1", "--format=%ae"], gitEnv)).toBe(
      "agent-local-999@letta.com",
    );
  });
});
