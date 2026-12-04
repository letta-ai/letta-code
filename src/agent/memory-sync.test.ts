import {
  afterAll,
  afterEach,
  beforeAll,
  test as bunTest,
  describe,
  expect,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { claimMemoryOperation } from "@/agent/memory-operation";
import {
  awaitMemorySyncBounded,
  resetPostTurnMemorySyncNotices,
  runPostTurnMemorySync,
} from "@/agent/memory-post-turn-sync";
import { readRepairMarkerUnlocked } from "@/agent/memory-repair";
import {
  pullMemory,
  syncAttachedAgentRepositories,
  syncMemoryRepo,
} from "@/agent/memory-sync";
import {
  createReflectionMemoryWorktree,
  sweepAbandonedMemoryWorktrees,
} from "@/agent/memory-worktree";
import { __testOverrideGetClient } from "@/backend/api/client";
import { settingsManager } from "@/settings-manager";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";
import type { SpawnBackgroundSubagentTaskArgs } from "@/tools/impl/task";

const MEMORY_SYNC_TEST_TIMEOUT_MS =
  process.platform === "win32" ? 45_000 : 15_000;

function test(
  name: string,
  callback: () => Promise<void>,
  timeout = MEMORY_SYNC_TEST_TIMEOUT_MS,
) {
  bunTest(name, callback, timeout);
}

const tempDirs: string[] = [];

const REMOTE_BACKEND = {
  capabilities: { remoteMemfs: true, localMemfs: false },
};

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Memory Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Memory Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readNormalized(filePath: string): string {
  return readFileSync(filePath, "utf-8").replace(/\r\n/g, "\n");
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let template: string;
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "ms-"));
  const seed = join(template, "seed");
  const remote = join(template, "remote.git");
  git(template, ["init", "--bare", remote]);
  git(template, ["init", "-b", "main", seed]);
  writeFileSync(join(seed, "note.md"), "base\n", "utf-8");
  git(seed, ["add", "note.md"]);
  git(seed, ["commit", "-m", "initial"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
});
afterAll(() => removeTestDirWithLockRetry(template));

function makeSyncedFixture(options?: {
  shallow?: boolean;
  repoName?: string;
  agentId?: string;
}): {
  root: string;
  remote: string;
  live: string;
  cloneOther: () => string;
} {
  const root = makeTempDir("memory-sync-redesign-");
  const remote = join(root, "remote.git");
  const live = join(
    root,
    "agents",
    options?.agentId ?? "agent",
    options?.repoName ?? "memory",
  );
  mkdirSync(dirname(live), { recursive: true });
  cpSync(join(template, "remote.git"), remote, { recursive: true });

  const cloneArgs = options?.shallow
    ? ["clone", "--depth", "1", pathToFileURL(remote).href, live]
    : ["clone", remote, live];
  git(root, cloneArgs);

  let cloneCount = 0;
  const cloneOther = (): string => {
    cloneCount += 1;
    const other = join(root, `other-${cloneCount}`);
    git(root, ["clone", remote, other]);
    return other;
  };

  return { root, remote, live, cloneOther };
}

function commitFile(
  repo: string,
  filename: string,
  content: string,
  message = `update ${filename}`,
): string {
  writeFileSync(join(repo, filename), content, "utf-8");
  git(repo, ["add", filename]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

async function withPullConfig(
  configDir: string,
  run: () => Promise<void>,
): Promise<void> {
  const originalConfigDir = process.env.LETTA_CONFIG_DIR;
  const originalFetch = globalThis.fetch;
  process.env.LETTA_CONFIG_DIR = configDir;
  __testOverrideGetClient(async () => ({ apiKey: "test-token" }));
  globalThis.fetch = (async () =>
    Response.json({ repositories: [] })) as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    __testOverrideGetClient(null);
    if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfigDir;
  }
}

afterEach(() => {
  resetPostTurnMemorySyncNotices();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("syncMemoryRepo", () => {
  test("pushes commits ahead while leaving an untracked file intact", async () => {
    const { live, remote } = makeSyncedFixture();
    const localSha = commitFile(live, "saved.md", "committed\n");
    writeFileSync(join(live, "stray.txt"), "untracked\n", "utf-8");

    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });

    expect(result.status).toBe("pushed");
    expect(git(remote, ["rev-parse", "main"])).toBe(localSha);
    expect(readNormalized(join(live, "stray.txt"))).toBe("untracked\n");
  });

  test("integrates diverged non-overlapping remote commits in a worktree and preserves first-parent main", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture();
    const localSha = commitFile(live, "local.md", "from local\n");
    const other = cloneOther();
    commitFile(other, "remote.md", "from remote\n");
    git(other, ["push", "origin", "main"]);

    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });

    expect(result.status).toBe("pushed");
    expect(result.remoteChangesLanded).toBe(true);
    expect(readNormalized(join(live, "local.md"))).toBe("from local\n");
    expect(readNormalized(join(live, "remote.md"))).toBe("from remote\n");
    expect(git(live, ["rev-parse", "HEAD^1"])).toBe(localSha);
    expect(git(remote, ["rev-parse", "main"])).toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
    expect(git(live, ["status", "--porcelain"])).toBe("");
  });

  test("repairs conflicting remote edits in a worktree while keeping live clean and integrating concurrent foreground commits", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture();
    const localSha = commitFile(live, "note.md", "local version\n");
    const other = cloneOther();
    commitFile(other, "note.md", "remote version\n");
    git(other, ["push", "origin", "main"]);

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    let pushedCallbacks = 0;
    let recompiled = 0;

    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      conversationId: "conv-1",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      onMemoryPushed: () => {
        pushedCallbacks += 1;
      },
      recompile: async () => {
        recompiled += 1;
        return "recompiled";
      },
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });

    expect(result.status).toBe("repair_started");
    expect(spawned).toHaveLength(1);
    const task = spawned[0];
    if (!task?.memoryScope?.primaryRoot || !task.onComplete) {
      throw new Error(
        "Expected repair task with worktree scope and onComplete",
      );
    }
    const worktreeDir = task.memoryScope.primaryRoot;
    expect(worktreeDir).not.toBe(live);
    expect(git(live, ["rev-parse", "HEAD"])).toBe(localSha);
    expect(git(live, ["status", "--porcelain"])).toBe("");

    const duplicate = await syncMemoryRepo({
      agentId: "agent-sync-test",
      conversationId: "conv-1",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(duplicate.status).toBe("repair_running");
    expect(spawned).toHaveLength(1);

    const foregroundSha = commitFile(live, "foreground.md", "mid-repair\n");

    writeFileSync(join(worktreeDir, "note.md"), "resolved version\n", "utf-8");
    git(worktreeDir, ["add", "note.md"]);
    git(worktreeDir, ["commit", "-m", "resolve conflict"]);

    await task.onComplete({ success: true });

    expect(readNormalized(join(live, "note.md"))).toBe("resolved version\n");
    expect(readNormalized(join(live, "foreground.md"))).toBe("mid-repair\n");
    expect(git(live, ["rev-parse", "HEAD^1"])).toBe(foregroundSha);
    expect(git(remote, ["rev-parse", "main"])).toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
    expect(existsSync(worktreeDir)).toBe(false);
    expect(await readRepairMarkerUnlocked(live)).toBeNull();
    expect(pushedCallbacks).toBe(1);
    expect(recompiled).toBe(1);
  });

  test("marks repair_gave_up when worker leaves unresolved conflict, and retries when remote advances", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture();
    commitFile(live, "note.md", "local version\n");
    const other = cloneOther();
    commitFile(other, "note.md", "remote version\n");
    git(other, ["push", "origin", "main"]);

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    const first = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(first.status).toBe("repair_started");
    await spawned[0]?.onComplete?.({ success: true });

    const marker = await readRepairMarkerUnlocked(live);
    expect(marker?.state).toBe("gave_up");

    const second = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(second.status).toBe("repair_gave_up");
    expect(spawned).toHaveLength(1);

    commitFile(other, "extra.md", "new remote commit\n");
    git(other, ["push", "origin", "main"]);

    const third = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(third.status).toBe("repair_started");
    expect(spawned).toHaveLength(2);
    expect(git(remote, ["rev-parse", "main"])).not.toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
  });

  test("returns blocked when uncommitted edit overlaps incoming change, and lands once committed", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture();
    commitFile(live, "note.md", "line 1\nline 2\nline 3\nline 4\nline 5\n");
    git(live, ["push", "origin", "main"]);

    const other = cloneOther();
    const remoteSha = commitFile(
      other,
      "note.md",
      "remote line 1\nline 2\nline 3\nline 4\nline 5\n",
    );
    git(other, ["push", "origin", "main"]);
    writeFileSync(
      join(live, "note.md"),
      "line 1\nline 2\nline 3\nline 4\nlocal line 5\n",
      "utf-8",
    );

    const blocked = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      fetchFirst: true,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });

    expect(blocked.status).toBe("blocked");
    expect(readNormalized(join(live, "note.md"))).toBe(
      "line 1\nline 2\nline 3\nline 4\nlocal line 5\n",
    );
    expect(git(live, ["rev-parse", "HEAD"])).not.toBe(remoteSha);

    git(live, ["add", "note.md"]);
    git(live, ["commit", "-m", "save local edit"]);
    const landed = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });
    expect(landed.status).toBe("pushed");
    expect(readNormalized(join(live, "note.md"))).toBe(
      "remote line 1\nline 2\nline 3\nline 4\nlocal line 5\n",
    );
    expect(git(remote, ["rev-parse", "main"])).toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
  });

  test("aborts an unfinished rebase while preserving unsaved tracked edits, untracked files, and unrelated stashes", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture();
    commitFile(live, "other.md", "tracked base\n");
    commitFile(live, "extra.md", "extra base\n");
    git(live, ["push", "origin", "main"]);

    writeFileSync(join(live, "old-stash.md"), "keep stash\n", "utf-8");
    git(live, ["add", "old-stash.md"]);
    git(live, ["stash", "push", "-m", "existing user stash"]);
    const stashBefore = git(live, ["rev-parse", "refs/stash"]);

    writeFileSync(join(live, "note.md"), "local conflicting\n", "utf-8");
    writeFileSync(join(live, "extra.md"), "local committed extra\n", "utf-8");
    git(live, ["add", "note.md", "extra.md"]);
    git(live, ["commit", "-m", "local commit touching conflicting and extra"]);

    const other = cloneOther();
    commitFile(other, "note.md", "remote conflicting\n");
    git(other, ["push", "origin", "main"]);

    git(live, ["fetch", "origin", "main"]);
    expect(() => git(live, ["rebase", "origin/main"])).toThrow();
    writeFileSync(join(live, "other.md"), "unsaved tracked edit\n", "utf-8");
    writeFileSync(join(live, "unsaved.md"), "agent unsaved note\n", "utf-8");

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });

    expect(result.status).toBe("repair_started");
    expect(existsSync(join(live, ".git", "rebase-merge"))).toBe(false);
    expect(readNormalized(join(live, "extra.md"))).toBe(
      "local committed extra\n",
    );
    expect(readNormalized(join(live, "other.md"))).toBe(
      "unsaved tracked edit\n",
    );
    expect(git(live, ["status", "--porcelain"])).toContain("M other.md");
    expect(readNormalized(join(live, "unsaved.md"))).toBe(
      "agent unsaved note\n",
    );
    expect(git(live, ["rev-parse", "refs/stash"])).toBe(stashBefore);
    expect(git(remote, ["rev-parse", "main"])).not.toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
  });

  test("makes one push and one fetch without retrying push when server rejects via pre-receive hook", async () => {
    const { live, remote } = makeSyncedFixture();
    const countFile = join(remote, "pre-receive-count");
    const hookPath = join(remote, "hooks", "pre-receive");
    writeFileSync(
      hookPath,
      `#!/bin/sh\necho x >> "${countFile.replace(/\\/g, "/")}"\necho "rejected by policy" >&2\nexit 1\n`,
      "utf-8",
    );
    chmodSync(hookPath, 0o755);

    commitFile(live, "local.md", "local\n");

    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });

    expect(result.status).toBe("push_failed");
    const lines = readFileSync(countFile, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  test("returns skipped when another process holds the repository lock", async () => {
    const { live } = makeSyncedFixture();
    commitFile(live, "local.md", "local\n");
    const release = await claimMemoryOperation(live);
    expect(release).not.toBeNull();
    try {
      const result = await syncMemoryRepo({
        agentId: "agent-sync-test",
        repoDir: live,
        backend: REMOTE_BACKEND,
        token: "test-token",
      });
      expect(result.status).toBe("skipped");
    } finally {
      await release?.();
    }
  });

  test("handles shallow shared-memory mounts for diverged pushes and read-only startup pulls", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture({
      shallow: true,
      repoName: "shared-notes",
    });
    commitFile(live, "local.md", "from shallow mount\n");
    const other = cloneOther();
    commitFile(other, "remote.md", "from teammate\n");
    git(other, ["push", "origin", "main"]);

    const remoteUrl = pathToFileURL(remote).href;
    const rwResult = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      repository: {
        name: "shared-notes",
        permissions: "read_write",
        remoteUrl,
      },
      backend: REMOTE_BACKEND,
      token: "test-token",
    });
    expect(rwResult.status).toBe("pushed");
    expect(readNormalized(join(live, "remote.md"))).toBe("from teammate\n");

    const roSkip = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      repository: {
        name: "shared-notes",
        permissions: "read_only",
        remoteUrl,
      },
      fetchFirst: false,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });
    expect(roSkip.status).toBe("skipped");

    git(other, ["pull", "--ff-only", "origin", "main"]);
    const nextRemoteSha = commitFile(other, "ro-update.md", "latest\n");
    git(other, ["push", "origin", "main"]);
    const roStartup = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      repository: {
        name: "shared-notes",
        permissions: "read_only",
        remoteUrl,
      },
      fetchFirst: true,
      allowRepair: false,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });
    expect(roStartup.status).toBe("updated");
    expect(git(live, ["rev-parse", "HEAD"])).toBe(nextRemoteSha);
  });

  test("sweeps abandoned worktrees per repository without touching sibling shared-repo worktrees", async () => {
    const primary = makeSyncedFixture({ repoName: "memory" });
    const sharedDir = join(dirname(primary.live), "shared-team");
    git(primary.root, ["clone", primary.remote, sharedDir]);

    const deadWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: primary.live,
      label: "sync",
    });
    const sharedWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: sharedDir,
      label: "sync",
    });

    const deadGitDir = git(deadWorktree.worktreeDir, [
      "rev-parse",
      "--git-dir",
    ]);
    const deadOwnerPath = join(
      resolve(deadWorktree.worktreeDir, deadGitDir),
      "letta-worktree-owner.json",
    );
    writeFileSync(
      deadOwnerPath,
      JSON.stringify({ pid: 999_999_999, started: "Thu Jan  1 00:00:00 1970" }),
      "utf-8",
    );

    const swept = await sweepAbandonedMemoryWorktrees(primary.live);
    expect(swept).toBe(1);
    expect(existsSync(deadWorktree.worktreeDir)).toBe(false);
    expect(existsSync(sharedWorktree.worktreeDir)).toBe(true);
  });

  bunTest(
    "bounded wait caps slow syncs and post-turn emits plain text warnings without system-reminder tags",
    async () => {
      const timedOut = await awaitMemorySyncBounded(
        new Promise<string>(() => {}),
        "slow sync test",
        25,
      );
      expect(timedOut).toBe("timed_out");

      const warnings: string[] = [];
      await runPostTurnMemorySync(
        {
          agentId: "agent-sync-test",
          emitWarning: (text) => {
            warnings.push(text);
          },
        },
        {
          syncRepo: async () => ({
            status: "push_failed",
            summary: "remote rejected",
            repoDir: "/tmp/memory",
            localOnly: false,
          }),
          listRepositories: async () => [],
        },
      );

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("push_failed");
      expect(warnings[0]).not.toContain("<system-reminder>");
    },
  );

  test("pullMemory integrates startup updates through unified sync without leaving live mid-rebase", async () => {
    const agentId = `agent-pull-${Date.now()}`;
    const { root, live, cloneOther } = makeSyncedFixture({ agentId });
    const other = cloneOther();
    const remoteSha = commitFile(other, "remote.md", "startup remote\n");
    git(other, ["push", "origin", "main"]);

    await withPullConfig(root, async () => {
      const result = await pullMemory(agentId);
      expect(result.updated).toBe(true);
      expect(git(live, ["rev-parse", "HEAD"])).toBe(remoteSha);
      expect(git(live, ["status", "--porcelain"])).toBe("");
    });
  });

  for (const [checkoutArgs, description] of [
    [["-b", "local-edits"], 'branch "local-edits"'],
    [["--detach"], "detached HEAD state"],
  ] as const) {
    test(`blocks sync and pull on ${description} before changing refs`, async () => {
      const agentId = "agent-pull-blocked";
      const { root, live, remote, cloneOther } = makeSyncedFixture({ agentId });
      git(live, ["checkout", ...checkoutArgs]);
      const mainSha = git(live, ["rev-parse", "main"]);
      const localSha = commitFile(live, "local.md", "local edits\n");
      const other = cloneOther();
      const remoteSha = commitFile(other, "remote.md", "remote edits\n");
      git(other, ["push", "origin", "main"]);

      await withPullConfig(root, async () => {
        const result = await syncMemoryRepo({
          agentId,
          backend: REMOTE_BACKEND,
        });
        expect(result.status).toBe("blocked");
        expect(result.summary).toContain(`${description}. Switch to main`);
        expect(await pullMemory(agentId)).toEqual({
          updated: false,
          summary: `Pull failed: ${result.summary}`,
        });
        const throwingPull = pullMemory(agentId, { throwOnFailure: true });
        await expect(throwingPull).rejects.toThrow(result.summary);
      });
      const refs = git(live, ["rev-parse", "HEAD", "main", "origin/main"]);
      expect(refs.split(/\r?\n/)).toEqual([localSha, mainSha, mainSha]);
      expect(git(remote, ["rev-parse", "main"])).toBe(remoteSha);
    });
  }

  test("marks repair_gave_up instead of looping when conflict worker aborts merge without merging remote", async () => {
    const { live, cloneOther } = makeSyncedFixture();
    commitFile(live, "note.md", "local version\n");
    const other = cloneOther();
    commitFile(other, "note.md", "remote version\n");
    git(other, ["push", "origin", "main"]);

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    const first = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(first.status).toBe("repair_started");
    const worktreeDir = spawned[0]?.memoryScope?.primaryRoot;
    if (!worktreeDir) throw new Error("Expected worktree dir");

    git(worktreeDir, ["merge", "--abort"]);
    await spawned[0]?.onComplete?.({ success: true });

    expect(existsSync(worktreeDir)).toBe(false);
    expect((await readRepairMarkerUnlocked(live))?.state).toBe("gave_up");
    expect(spawned).toHaveLength(1);

    const second = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(second.status).toBe("repair_gave_up");
    expect(spawned).toHaveLength(1);
  });

  test("reclaims a dead repair process marker, sweeps its worktree, and launches repair again", async () => {
    const { live, cloneOther } = makeSyncedFixture();
    commitFile(live, "note.md", "local version\n");
    const other = cloneOther();
    commitFile(other, "note.md", "remote version\n");
    git(other, ["push", "origin", "main"]);

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    const first = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });
    expect(first.status).toBe("repair_started");
    const abandonedWorktree = spawned[0]?.memoryScope?.primaryRoot;
    if (!abandonedWorktree) throw new Error("Expected repair worktree");

    const deadIdentity = {
      pid: 999_999_999,
      started: "Thu Jan  1 00:00:00 1970",
    };
    const existingMarker = await readRepairMarkerUnlocked(live);
    if (!existingMarker) throw new Error("Expected repair marker");
    writeFileSync(
      join(live, ".git", "letta-memory-repair.json"),
      JSON.stringify({ ...existingMarker, ...deadIdentity }),
      "utf-8",
    );
    const wtGitDir = git(abandonedWorktree, ["rev-parse", "--git-dir"]);
    writeFileSync(
      join(resolve(abandonedWorktree, wtGitDir), "letta-worktree-owner.json"),
      JSON.stringify(deadIdentity),
      "utf-8",
    );

    const retried = await syncMemoryRepo({
      agentId: "agent-sync-test",
      repoDir: live,
      backend: REMOTE_BACKEND,
      token: "test-token",
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });

    expect(retried.status).toBe("repair_started");
    expect(spawned).toHaveLength(2);
    expect(existsSync(abandonedWorktree)).toBe(false);
    expect(spawned[1]?.memoryScope?.primaryRoot).not.toBe(abandonedWorktree);
  });

  test("repairs shared-repository conflicts in a worktree with writable shared git dir and skips primary recompile", async () => {
    const { live, remote, cloneOther } = makeSyncedFixture({
      shallow: true,
      repoName: "shared-notes",
    });
    const localSha = commitFile(live, "note.md", "local shared\n");
    const other = cloneOther();
    commitFile(other, "note.md", "remote shared\n");
    git(other, ["push", "origin", "main"]);

    const spawned: SpawnBackgroundSubagentTaskArgs[] = [];
    let recompiled = 0;
    const result = await syncMemoryRepo({
      agentId: "agent-sync-test",
      conversationId: "conv-shared",
      repoDir: live,
      repository: {
        name: "shared-notes",
        permissions: "read_write",
        remoteUrl: pathToFileURL(remote).href,
      },
      backend: REMOTE_BACKEND,
      token: "test-token",
      recompile: async () => {
        recompiled += 1;
        return "recompiled";
      },
      spawnRepair: (args) => {
        spawned.push(args);
      },
    });

    expect(result.status).toBe("repair_started");
    const task = spawned[0];
    if (!task?.memoryScope?.primaryRoot || !task.onComplete) {
      throw new Error("Expected shared-repo repair task");
    }
    const worktreeDir = task.memoryScope.primaryRoot;
    expect(task.memoryScope.writableRoots).toContain(worktreeDir);
    expect(
      task.memoryScope.writableRoots.map((root) => realpathSync.native(root)),
    ).toContain(realpathSync.native(join(live, ".git")));
    expect(git(live, ["rev-parse", "HEAD"])).toBe(localSha);
    expect(git(live, ["status", "--porcelain"])).toBe("");

    const resolvedNote =
      "---\nname: note\ndescription: Shared note\n---\nmerged shared\n";
    writeFileSync(join(worktreeDir, "note.md"), resolvedNote, "utf-8");
    git(worktreeDir, ["add", "note.md"]);
    git(worktreeDir, ["commit", "-m", "resolve shared conflict"]);

    await task.onComplete({ success: true });

    expect(readNormalized(join(live, "note.md"))).toBe(resolvedNote);
    expect(git(remote, ["rev-parse", "main"])).toBe(
      git(live, ["rev-parse", "HEAD"]),
    );
    expect(recompiled).toBe(0);
  });

  test("syncAttachedAgentRepositories runs startup shared-repo sync through syncMemoryRepo", async () => {
    const root = makeTempDir("shared-startup-sync-");
    const agentId = `agent-shared-startup-${Date.now()}`;
    const repoName = "team-notes";
    const remote = join(
      root,
      "v1",
      "git",
      agentId,
      "repositories",
      `${repoName}.git`,
    );
    const seed = join(root, "seed");
    const other = join(root, "other");
    const fakeHome = makeTempDir("shared-startup-home-");
    const mountDir = join(fakeHome, ".letta", "agents", agentId, repoName);

    mkdirSync(dirname(remote), { recursive: true });
    mkdirSync(dirname(mountDir), { recursive: true });
    git(root, ["init", "--bare", remote]);
    git(root, ["init", "-b", "main", seed]);
    writeFileSync(
      join(seed, "note.md"),
      "---\ndescription: Base note\n---\nbase\n",
      "utf-8",
    );
    git(seed, ["add", "note.md"]);
    git(seed, ["commit", "-m", "initial"]);
    git(seed, ["remote", "add", "origin", remote]);
    git(seed, ["push", "-u", "origin", "main"]);
    git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);

    git(root, ["clone", "--depth", "1", pathToFileURL(remote).href, mountDir]);
    commitFile(
      mountDir,
      "local-note.md",
      "---\ndescription: Local note\n---\nlocal work\n",
    );

    git(root, ["clone", remote, other]);
    commitFile(
      other,
      "remote-note.md",
      "---\ndescription: Remote note\n---\nteammate work\n",
    );
    git(other, ["push", "origin", "main"]);

    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalConfigDir = process.env.LETTA_CONFIG_DIR;
    const originalMemfsUrl = process.env.LETTA_MEMFS_BASE_URL;
    const originalApiKey = process.env.LETTA_API_KEY;
    const originalFetch = globalThis.fetch;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.LETTA_CONFIG_DIR = join(fakeHome, ".letta");
    process.env.LETTA_MEMFS_BASE_URL = pathToFileURL(root).href;
    process.env.LETTA_API_KEY = "test-token";
    await settingsManager.reset();
    await settingsManager.initialize();
    __testOverrideGetClient(async () => ({ apiKey: "test-token" }));
    globalThis.fetch = (async (input) => {
      if (String(input).includes(`/v1/agents/${agentId}/repositories`)) {
        return Response.json({
          repositories: [
            {
              id: "repo-team-notes",
              name: repoName,
              is_primary: false,
              permissions: "read_write",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }) as typeof fetch;

    try {
      const result = await syncAttachedAgentRepositories(agentId);
      expect(result.failed).toBe(0);
      expect(result.mounted).toBe(1);
      expect(readNormalized(join(mountDir, "local-note.md"))).toContain(
        "local work\n",
      );
      expect(readNormalized(join(mountDir, "remote-note.md"))).toContain(
        "teammate work\n",
      );
      expect(git(remote, ["rev-parse", "main"])).toBe(
        git(mountDir, ["rev-parse", "HEAD"]),
      );
      expect(existsSync(join(mountDir, ".git", "hooks", "pre-commit"))).toBe(
        true,
      );
    } finally {
      globalThis.fetch = originalFetch;
      __testOverrideGetClient(null);
      await settingsManager.reset();
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = originalConfigDir;
      if (originalMemfsUrl === undefined)
        delete process.env.LETTA_MEMFS_BASE_URL;
      else process.env.LETTA_MEMFS_BASE_URL = originalMemfsUrl;
      if (originalApiKey === undefined) delete process.env.LETTA_API_KEY;
      else process.env.LETTA_API_KEY = originalApiKey;
    }
  });

  test(
    "timed-out push returns push_failed and skips the follow-up fetch",
    async () => {
      const { live } = makeSyncedFixture();
      commitFile(live, "pending.md", "hangs on push\n");

      const requests: string[] = [];
      const sockets = new Set<import("node:net").Socket>();
      const server = createServer((req, _res) => {
        requests.push(req.url ?? "");
      });
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Expected TCP address");
        }
        git(live, [
          "remote",
          "set-url",
          "origin",
          `http://127.0.0.1:${address.port}/repo.git`,
        ]);

        const result = await syncMemoryRepo({
          agentId: "agent-sync-timeout",
          repoDir: live,
          backend: REMOTE_BACKEND,
          token: "test-token",
          gitTimeoutMs: 5000,
        });

        expect(result.status).toBe("push_failed");
        expect(
          requests.some((url) => url.includes("service=git-receive-pack")),
        ).toBe(true);
        expect(
          requests.some((url) => url.includes("service=git-upload-pack")),
        ).toBe(false);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    process.platform === "win32" ? 45_000 : 20_000,
  );
});
