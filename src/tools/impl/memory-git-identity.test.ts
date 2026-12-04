import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLocalMemfsGitConfig } from "@/agent/memory-git";
import { settingsManager } from "@/settings-manager";
import { getShellEnv } from "@/tools/impl/shell-env";

const TRACKED_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "LETTA_CONFIG_DIR",
  "AGENT_ID",
  "LETTA_AGENT_ID",
  "AGENT_NAME",
  "LETTA_PARENT_AGENT_ID",
  "MEMORY_DIR",
  "LETTA_MEMORY_DIR",
  "LETTA_MEMORY_DIR_EXPLICIT",
  "LETTA_LOCAL_BACKEND_EXPERIMENTAL",
  "LETTA_SUBAGENT_LAUNCH_PROFILE",
  "LETTA_SANDBOX_SCRATCH_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_CONFIG_COUNT",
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

function createIsolatedGitEnv(
  shellEnv: NodeJS.ProcessEnv,
  tempRoot: string,
): NodeJS.ProcessEnv {
  const emptyGlobalConfig = join(tempRoot, "empty.gitconfig");
  writeFileSync(emptyGlobalConfig, "", "utf8");
  return {
    ...shellEnv,
    GIT_CONFIG_GLOBAL: emptyGlobalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function initRepoWithInitialCommit(
  repoDir: string,
  userName: string,
  userEmail: string,
  env: NodeJS.ProcessEnv,
): void {
  mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"], env);
  runGit(repoDir, ["config", "user.name", userName], env);
  runGit(repoDir, ["config", "user.email", userEmail], env);
  writeFileSync(join(repoDir, "init.md"), "init\n", "utf8");
  runGit(repoDir, ["add", "init.md"], env);
  runGit(repoDir, ["commit", "-m", "chore: initial"], env);
}

beforeEach(async () => {
  savedEnv = {};
  for (const key of TRACKED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const testHome = createTempDir("memory-git-id-home-");
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LETTA_CONFIG_DIR = join(testHome, ".letta");
  await settingsManager.reset();
  await settingsManager.initialize();
});

afterEach(async () => {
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
  await settingsManager.reset();
});

describe("memory git commit identity", () => {
  test("primary agent scopes identity to memory and shared memory repos without overriding user code repos", async () => {
    const tempRoot = createTempDir("primary-scope-");
    const agentId = "agent-primary-123";
    settingsManager.setMemfsEnabled(agentId, true);
    process.env.AGENT_ID = agentId;
    process.env.AGENT_NAME = "Primary Agent";

    const shellEnv = await getShellEnv();
    expect(shellEnv.GIT_AUTHOR_NAME).toBeUndefined();
    expect(shellEnv.GIT_AUTHOR_EMAIL).toBeUndefined();
    expect(shellEnv.MEMORY_DIR).toBeDefined();

    const gitEnv = createIsolatedGitEnv(shellEnv, tempRoot);
    const memoryDir = shellEnv.MEMORY_DIR as string;
    const sharedDir = join(memoryDir, "..", "shared-notes");
    const userRepoDir = join(tempRoot, "user-code");

    mkdirSync(memoryDir, { recursive: true });
    runGit(memoryDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(memoryDir, "note.md"), "primary memory\n", "utf8");
    runGit(memoryDir, ["add", "note.md"], gitEnv);
    runGit(memoryDir, ["commit", "-m", "memory(self): primary note"], gitEnv);
    expect(runGit(memoryDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      "Primary Agent <agent-primary-123@letta.com>",
    );

    mkdirSync(sharedDir, { recursive: true });
    runGit(sharedDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(sharedDir, "team.md"), "shared note\n", "utf8");
    runGit(sharedDir, ["add", "team.md"], gitEnv);
    runGit(sharedDir, ["commit", "-m", "memory(self): shared note"], gitEnv);
    expect(runGit(sharedDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      "Primary Agent <agent-primary-123@letta.com>",
    );

    initRepoWithInitialCommit(
      userRepoDir,
      "Human Developer",
      "human@example.com",
      gitEnv,
    );
    writeFileSync(
      join(userRepoDir, "code.ts"),
      "export const x = 1;\n",
      "utf8",
    );
    runGit(userRepoDir, ["add", "code.ts"], gitEnv);
    runGit(userRepoDir, ["commit", "-m", "feat: user commit"], gitEnv);
    expect(
      runGit(userRepoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe("Human Developer <human@example.com>");
  });

  test("subagent attributes memory, worktree, and shared commits to itself while preserving explicit --author and user code repo identity", async () => {
    const tempRoot = createTempDir("subagent-scope-");
    const parentAgentId = "agent-parent-100";
    const childAgentId = "agent-worker-456";
    const configDir = process.env.LETTA_CONFIG_DIR as string;
    const parentAgentDir = join(configDir, "agents", parentAgentId);
    const parentMemoryDir = join(parentAgentDir, "memory");
    const worktreeDir = join(parentAgentDir, "memory-worktrees", "refl-1");
    const sharedDir = join(parentAgentDir, "shared-notes");
    const userRepoDir = join(tempRoot, "user-code");

    const baseGitEnv = createIsolatedGitEnv(process.env, tempRoot);
    initRepoWithInitialCommit(
      parentMemoryDir,
      "Parent Agent",
      `${parentAgentId}@letta.com`,
      baseGitEnv,
    );
    mkdirSync(join(parentAgentDir, "memory-worktrees"), { recursive: true });
    runGit(
      parentMemoryDir,
      ["worktree", "add", "-b", "refl-branch", worktreeDir],
      baseGitEnv,
    );
    initRepoWithInitialCommit(
      sharedDir,
      "Parent Agent",
      `${parentAgentId}@letta.com`,
      baseGitEnv,
    );
    initRepoWithInitialCommit(
      userRepoDir,
      "Human Developer",
      "human@example.com",
      baseGitEnv,
    );

    process.env.AGENT_ID = childAgentId;
    process.env.AGENT_NAME = 'Memory "Worker" Bot';
    process.env.LETTA_PARENT_AGENT_ID = parentAgentId;
    process.env.MEMORY_DIR = worktreeDir;

    const shellEnv = await getShellEnv();
    const gitEnv = createIsolatedGitEnv(shellEnv, tempRoot);

    writeFileSync(join(parentMemoryDir, "direct.md"), "from child\n", "utf8");
    runGit(parentMemoryDir, ["add", "direct.md"], gitEnv);
    runGit(parentMemoryDir, ["commit", "-m", "memory(self): direct"], gitEnv);
    expect(
      runGit(parentMemoryDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe('Memory "Worker" Bot <agent-worker-456@letta.com>');

    writeFileSync(join(worktreeDir, "wt.md"), "from worktree\n", "utf8");
    runGit(worktreeDir, ["add", "wt.md"], gitEnv);
    runGit(worktreeDir, ["commit", "-m", "memory(dream): worktree"], gitEnv);
    expect(
      runGit(worktreeDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe('Memory "Worker" Bot <agent-worker-456@letta.com>');

    writeFileSync(join(worktreeDir, "wt.md"), "explicit author\n", "utf8");
    runGit(worktreeDir, ["add", "wt.md"], gitEnv);
    runGit(
      worktreeDir,
      [
        "commit",
        "--author=Reflection Subagent <child-789@letta.com>",
        "-m",
        "chore(reflection): override author",
      ],
      gitEnv,
    );
    expect(
      runGit(worktreeDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe("Reflection Subagent <child-789@letta.com>");

    writeFileSync(join(sharedDir, "shared.md"), "from child\n", "utf8");
    runGit(sharedDir, ["add", "shared.md"], gitEnv);
    runGit(sharedDir, ["commit", "-m", "memory(self): shared"], gitEnv);
    expect(runGit(sharedDir, ["log", "-1", "--format=%an <%ae>"], gitEnv)).toBe(
      'Memory "Worker" Bot <agent-worker-456@letta.com>',
    );

    writeFileSync(join(userRepoDir, "app.ts"), "export const y = 2;\n", "utf8");
    runGit(userRepoDir, ["add", "app.ts"], gitEnv);
    runGit(userRepoDir, ["commit", "-m", "feat: code change"], gitEnv);
    expect(
      runGit(userRepoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe("Human Developer <human@example.com>");
  });

  test("general subagent without MEMORY_DIR attributes parent memory commits to itself and sanitizes newlines", async () => {
    const tempRoot = createTempDir("general-subagent-scope-");
    const parentAgentId = "agent-parent-200";
    const childAgentId = "agent-general-777";
    const configDir = process.env.LETTA_CONFIG_DIR as string;
    const parentMemoryDir = join(configDir, "agents", parentAgentId, "memory");
    const userRepoDir = join(tempRoot, "user-code");

    const baseGitEnv = createIsolatedGitEnv(process.env, tempRoot);
    initRepoWithInitialCommit(
      parentMemoryDir,
      "Parent Agent",
      `${parentAgentId}@letta.com`,
      baseGitEnv,
    );
    initRepoWithInitialCommit(
      userRepoDir,
      "Human Developer",
      "human@example.com",
      baseGitEnv,
    );

    process.env.AGENT_ID = childAgentId;
    process.env.AGENT_NAME = "General\n[core]\n\tsshCommand = evil";
    process.env.LETTA_PARENT_AGENT_ID = parentAgentId;

    const shellEnv = await getShellEnv();
    expect(shellEnv.MEMORY_DIR).toBeUndefined();
    const gitEnv = createIsolatedGitEnv(shellEnv, tempRoot);

    writeFileSync(join(parentMemoryDir, "note.md"), "general note\n", "utf8");
    runGit(parentMemoryDir, ["add", "note.md"], gitEnv);
    runGit(parentMemoryDir, ["commit", "-m", "memory(self): general"], gitEnv);
    expect(runGit(parentMemoryDir, ["log", "-1", "--format=%ae"], gitEnv)).toBe(
      "agent-general-777@letta.com",
    );
    expect(() =>
      runGit(parentMemoryDir, ["config", "--get", "core.sshCommand"], gitEnv),
    ).toThrow();

    writeFileSync(
      join(userRepoDir, "file.ts"),
      "export const z = 3;\n",
      "utf8",
    );
    runGit(userRepoDir, ["add", "file.ts"], gitEnv);
    runGit(userRepoDir, ["commit", "-m", "feat: general code"], gitEnv);
    expect(
      runGit(userRepoDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
    ).toBe("Human Developer <human@example.com>");
  });

  test("ensureLocalMemfsGitConfig lets direct commits succeed without --author or global git config", async () => {
    const repoDir = createTempDir("memfs-local-identity-");
    const gitEnv = createIsolatedGitEnv(process.env, repoDir);

    runGit(repoDir, ["init", "-b", "main"], gitEnv);
    await ensureLocalMemfsGitConfig(repoDir, "agent-local-999");

    writeFileSync(join(repoDir, "persona.md"), "notes\n", "utf8");
    runGit(repoDir, ["add", "persona.md"], gitEnv);
    runGit(repoDir, ["commit", "-m", "chore: update memory"], gitEnv);

    expect(runGit(repoDir, ["log", "-1", "--format=%ae"], gitEnv)).toBe(
      "agent-local-999@letta.com",
    );
  });

  test("writes git-identities into LETTA_SANDBOX_SCRATCH_DIR and commits when LETTA_CONFIG_DIR is read-only", async () => {
    const tempRoot = createTempDir("confined-git-identity-");
    const scratchDir = createTempDir("confined-git-scratch-");
    const configDir = process.env.LETTA_CONFIG_DIR as string;
    const parentAgentId = "agent-parent-ro";
    const childAgentId = "agent-reflection-ro";
    const parentMemoryDir = join(configDir, "agents", parentAgentId, "memory");

    const baseGitEnv = createIsolatedGitEnv(process.env, tempRoot);
    initRepoWithInitialCommit(
      parentMemoryDir,
      "Parent Agent",
      `${parentAgentId}@letta.com`,
      baseGitEnv,
    );

    process.env.AGENT_ID = childAgentId;
    process.env.AGENT_NAME = "Reflection Bot";
    process.env.LETTA_PARENT_AGENT_ID = parentAgentId;
    process.env.MEMORY_DIR = parentMemoryDir;
    process.env.LETTA_SANDBOX_SCRATCH_DIR = scratchDir;

    if (process.platform !== "win32") {
      chmodSync(configDir, 0o555);
    }
    try {
      const shellEnv = await getShellEnv();
      const scratchIdentities = join(scratchDir, "git-identities");
      expect(existsSync(join(configDir, "git-identities"))).toBe(false);
      expect(existsSync(scratchIdentities)).toBe(true);
      expect(
        readdirSync(scratchIdentities).some((f) => f.endsWith(".gitconfig")),
      ).toBe(true);

      const gitEnv = createIsolatedGitEnv(shellEnv, tempRoot);
      writeFileSync(join(parentMemoryDir, "learned.md"), "insight\n", "utf8");
      runGit(parentMemoryDir, ["add", "learned.md"], gitEnv);
      runGit(
        parentMemoryDir,
        ["commit", "-m", "feat(reflection): note"],
        gitEnv,
      );
      expect(
        runGit(parentMemoryDir, ["log", "-1", "--format=%an <%ae>"], gitEnv),
      ).toBe("Reflection Bot <agent-reflection-ro@letta.com>");
    } finally {
      if (process.platform !== "win32") {
        chmodSync(configDir, 0o755);
      }
    }
  });
});
