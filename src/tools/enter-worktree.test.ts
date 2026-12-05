import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { enter_worktree } from "@/tools/impl/enter-worktree";
import {
  clearTools,
  executeTool,
  loadSpecificTools,
  prepareCurrentToolExecutionContext,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  acquireWorktreeLock,
  releaseWorktreeLock,
} from "@/utils/worktree-lock";
import { resetRemoteSettingsCache } from "@/websocket/listener/remote-settings";
import { setActiveRuntime } from "@/websocket/listener/runtime";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Letta Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Letta Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function createRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), "letta-enter-worktree-repo-"));
  git(["init", "-b", "main"], repo);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  git(["add", "README.md"], repo);
  git(["commit", "-m", "initial commit"], repo);
  return await realpath(repo);
}

function toolReturnText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (
          item &&
          typeof item === "object" &&
          "text" in item &&
          typeof item.text === "string"
        ) {
          return item.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(value);
}

describe("EnterWorktree tool", () => {
  let tempDirs: string[] = [];
  const originalCwd = process.cwd();
  const originalHome = process.env.HOME;
  const originalUserCwd = process.env.USER_CWD;

  beforeEach(async () => {
    tempDirs = [];
    clearTools();
    resetRemoteSettingsCache();
    setActiveRuntime(null);
    const fakeHome = await mkdtemp(
      path.join(tmpdir(), "letta-enter-worktree-home-"),
    );
    tempDirs.push(fakeHome);
    process.env.HOME = fakeHome;
    await settingsManager.reset();
    await settingsManager.initialize();
  });

  afterEach(async () => {
    setActiveRuntime(null);
    clearTools();
    resetRemoteSettingsCache();
    await settingsManager.reset();
    process.chdir(originalCwd);
    if (originalUserCwd === undefined) {
      delete process.env.USER_CWD;
    } else {
      process.env.USER_CWD = originalUserCwd;
    }
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function trackRepo(): Promise<string> {
    const repo = await createRepo();
    tempDirs.push(repo);
    return repo;
  }

  test("updates the active tool context so same-turn tools use the new cwd", async () => {
    const repo = await trackRepo();
    setActiveRuntime(null);
    await loadSpecificTools(["EnterWorktree", "Bash"]);

    const prepared = await runWithRuntimeContext(
      { workingDirectory: repo },
      () => prepareCurrentToolExecutionContext({ workingDirectory: repo }),
    );

    try {
      const createResult = await executeTool(
        "EnterWorktree",
        { name: "Same Turn Feature", refresh_base: false },
        { toolContextId: prepared.contextId },
      );
      expect(createResult.status).toBe("success");
      const createdText = toolReturnText(createResult.toolReturn);
      const worktreePath = createdText.match(/^Path: (.+)$/m)?.[1];
      if (!worktreePath) {
        throw new Error(
          `Expected worktree path in tool return: ${createdText}`,
        );
      }

      const pwdResult = await executeTool(
        "Bash",
        { command: 'node -e "console.log(process.cwd())"' },
        { toolContextId: prepared.contextId },
      );

      expect(pwdResult.status).toBe("success");
      expect(toolReturnText(pwdResult.toolReturn).trim()).toBe(worktreePath);
    } finally {
      releaseToolExecutionContext(prepared.contextId);
    }
  });

  test("fetches the remote default branch before creating the worktree", async () => {
    const repo = await trackRepo();
    const remote = await mkdtemp(
      path.join(tmpdir(), "letta-enter-worktree-remote-"),
    );
    const otherClone = await mkdtemp(
      path.join(tmpdir(), "letta-enter-worktree-clone-"),
    );
    tempDirs.push(remote, otherClone);

    git(["init", "--bare", "-b", "main"], remote);
    git(["remote", "add", "origin", remote], repo);
    git(["push", "-u", "origin", "main"], repo);

    git(["clone", remote, otherClone], path.dirname(otherClone));
    await writeFile(path.join(otherClone, "REMOTE.md"), "latest remote\n");
    git(["add", "REMOTE.md"], otherClone);
    git(["commit", "-m", "remote update"], otherClone);
    git(["push", "origin", "main"], otherClone);

    const result = await runWithRuntimeContext({ workingDirectory: repo }, () =>
      enter_worktree({
        name: "Latest Remote",
        switch_cwd: false,
      }),
    );

    expect(result.status).toBe("success");
    if (!result.worktree_path) {
      throw new Error("Expected EnterWorktree to return a worktree path");
    }
    expect(result.base_ref).toBe("origin/main");
    const remoteFile = await readFile(
      path.join(result.worktree_path, "REMOTE.md"),
      "utf8",
    );
    expect(remoteFile.replace(/\r\n/g, "\n")).toBe("latest remote\n");
  });

  test("refuses to enter a worktree outside .letta/worktrees", async () => {
    const repo = await trackRepo();
    const external = await mkdtemp(
      path.join(tmpdir(), "letta-enter-worktree-external-"),
    );
    tempDirs.push(external);
    const externalWorktree = path.join(external, "wt");
    git(
      [
        "worktree",
        "add",
        "--no-track",
        "-b",
        "external-branch",
        externalWorktree,
        "HEAD",
      ],
      repo,
    );

    const result = await runWithRuntimeContext({ workingDirectory: repo }, () =>
      enter_worktree({ path: externalWorktree }),
    );

    expect(result.status).toBe("error");
    expect(result.content[0]?.text).toContain("only worktrees under");
  });

  test("refuses to enter an unregistered directory under .letta/worktrees", async () => {
    const repo = await trackRepo();
    const ghost = path.join(repo, ".letta", "worktrees", "ghost");
    await mkdir(ghost, { recursive: true });

    const result = await runWithRuntimeContext({ workingDirectory: repo }, () =>
      enter_worktree({ path: ghost }),
    );

    expect(result.status).toBe("error");
    expect(result.content[0]?.text).toContain("not a registered worktree");
  });

  test("blocks a second agent from entering a worktree another agent holds", async () => {
    const repo = await trackRepo();
    setActiveRuntime(null);

    const created = await runWithRuntimeContext(
      { workingDirectory: repo },
      () =>
        enter_worktree({
          name: "Shared Worktree",
          refresh_base: false,
          switch_cwd: false,
        }),
    );
    expect(created.status).toBe("success");
    const worktree = created.worktree_path;
    if (!worktree) {
      throw new Error("Expected EnterWorktree to return a worktree path");
    }

    const first = await runWithRuntimeContext(
      { agentId: "agent-1", conversationId: "conv-a", workingDirectory: repo },
      () => enter_worktree({ path: worktree }),
    );
    expect(first.status).toBe("success");
    expect(first.content[0]?.text).toContain("Lock:");

    const blocked = await runWithRuntimeContext(
      { agentId: "agent-2", conversationId: "conv-b", workingDirectory: repo },
      () => enter_worktree({ path: worktree }),
    );
    expect(blocked.status).toBe("error");
    expect(blocked.content[0]?.text).toContain("in use by another agent");
    expect(blocked.content[0]?.text).toContain("force: true");

    const forced = await runWithRuntimeContext(
      { agentId: "agent-2", conversationId: "conv-b", workingDirectory: repo },
      () => enter_worktree({ path: worktree, force: true }),
    );
    expect(forced.status).toBe("success");
    expect(forced.content[0]?.text).toContain("force-claimed");
  });

  test("releases the lock when a conversation switches to another worktree", async () => {
    const repo = await trackRepo();
    setActiveRuntime(null);

    const one = await runWithRuntimeContext({ workingDirectory: repo }, () =>
      enter_worktree({
        name: "Worktree One",
        refresh_base: false,
        switch_cwd: false,
      }),
    );
    const two = await runWithRuntimeContext({ workingDirectory: repo }, () =>
      enter_worktree({
        name: "Worktree Two",
        refresh_base: false,
        switch_cwd: false,
      }),
    );
    const pathOne = one.worktree_path;
    const pathTwo = two.worktree_path;
    if (!pathOne || !pathTwo) {
      throw new Error("Expected EnterWorktree to return worktree paths");
    }

    await runWithRuntimeContext(
      { conversationId: "conv-a", workingDirectory: repo },
      () => enter_worktree({ path: pathOne }),
    );
    await runWithRuntimeContext(
      { conversationId: "conv-a", workingDirectory: pathOne },
      () => enter_worktree({ path: pathTwo }),
    );

    const reused = await runWithRuntimeContext(
      { conversationId: "conv-b", workingDirectory: repo },
      () => enter_worktree({ path: pathOne }),
    );
    expect(reused.status).toBe("success");
  });

  test("reclaims a stale lock left by a dead process and supports release", async () => {
    const repo = await trackRepo();
    setActiveRuntime(null);

    const created = await runWithRuntimeContext(
      { workingDirectory: repo },
      () =>
        enter_worktree({
          name: "Stale Worktree",
          refresh_base: false,
          switch_cwd: false,
        }),
    );
    const worktree = created.worktree_path;
    if (!worktree) {
      throw new Error("Expected EnterWorktree to return a worktree path");
    }
    const gitDir = git(["rev-parse", "--absolute-git-dir"], worktree);

    await writeFile(
      path.join(gitDir, "letta-enter.lock"),
      JSON.stringify({
        conversationId: "ghost-conv",
        agentId: null,
        pid: 999999,
        hostname: hostname(),
        acquiredAt: "2020-01-01T00:00:00.000Z",
      }),
    );

    const owner = { conversationId: "live-conv", agentId: "agent-1" };
    const reclaimed = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner,
    });
    expect(reclaimed.outcome).toBe("reclaimed");

    const reentrant = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner,
    });
    expect(reentrant.outcome).toBe("reentrant");

    expect(await releaseWorktreeLock({ worktreeGitDir: gitDir, owner })).toBe(
      true,
    );
    expect(await releaseWorktreeLock({ worktreeGitDir: gitDir, owner })).toBe(
      false,
    );
  });
});
