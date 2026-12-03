import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createMemorySyncNoticeTracker,
  formatMemorySyncWarning,
  resetPostTurnMemorySyncNotices,
  runPostTurnMemorySync,
} from "@/agent/memory-post-turn-sync";
import {
  type MemorySyncResult,
  type SyncMemoryRepoParams,
  syncMemoryRepo,
} from "@/agent/memory-sync";
import { __testSetBackend, type Backend } from "@/backend";
import type { SpawnBackgroundSubagentTaskArgs } from "@/tools/impl/task";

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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function makeSyncedFixture(): {
  root: string;
  remote: string;
  live: string;
  cloneOther: () => string;
} {
  const root = makeTempDir("memory-post-turn-sync-");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const live = join(root, "agent", "memory");
  mkdirSync(dirname(live), { recursive: true });
  git(root, ["init", "--bare", remote]);
  git(root, ["init", "-b", "main", seed]);
  writeFileSync(join(seed, "note.md"), "base\n", "utf-8");
  git(seed, ["add", "note.md"]);
  git(seed, ["commit", "-m", "initial"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["clone", remote, live]);

  let cloneCount = 0;
  const cloneOther = (): string => {
    cloneCount += 1;
    const other = join(root, `other-${cloneCount}`);
    git(root, ["clone", remote, other]);
    return other;
  };

  return { root, remote, live, cloneOther };
}

afterEach(() => {
  __testSetBackend(null);
  resetPostTurnMemorySyncNotices();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("post-turn memory sync failure surfacing", () => {
  test.each([
    [
      [
        "To https://example.com/memory.git",
        " ! [rejected] main -> main (non-fast-forward)",
        "error: failed to push some refs",
        "hint: Integrate the remote changes before pushing again.",
      ].join("\n"),
      "! [rejected] main -> main (non-fast-forward)",
    ],
    [
      "fatal: unable to access 'https://user:secret@example.com/memory.git/': The requested URL returned error: 403",
      "unable to access 'https://user:***@example.com/memory.git/': The requested URL returned error: 403 Check the Git remote and credentials.",
    ],
  ])("renders one line for Git stderr %s", (stderr, summary) => {
    expect(
      formatMemorySyncWarning({
        status: "push_failed",
        summary: `git -c commit.gpgsign=false -c http.extraHeader=Authorization: Basic sample push -u origin main failed: ${stderr}`,
        repoDir: "/tmp/memory",
        localOnly: false,
      }),
    ).toBe(`Memory sync failed (push_failed): ${summary}`);
  });

  test("deduplicates push_failed across consecutive failures and non-recovery statuses, then re-emits after recovery", async () => {
    const tracker = createMemorySyncNoticeTracker();
    const warnings: string[] = [];
    const sequence: MemorySyncResult[] = [
      {
        status: "push_failed",
        summary: "remote: 503 attempt 1",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "push_failed",
        summary: "remote: 503 attempt 2",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "skipped",
        summary: "Memory operation lock is busy.",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "blocked",
        summary: "Uncommitted edits overlap incoming remote changes.",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "repair_started",
        summary: "Merge conflicted",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:abc123",
      },
      {
        status: "repair_running",
        summary: "Merge conflicted",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:abc123",
      },
      {
        status: "push_failed",
        summary: "still failing before recovery",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "pushed",
        summary: "Pushed 1 commit.",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "push_failed",
        summary: "remote: 401 after recovery",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "updated",
        summary: "Fast-forwarded memory.",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "push_failed",
        summary: "remote: 500 after update",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "clean",
        summary: "No pending memory changes.",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "push_failed",
        summary: "remote: timeout after clean",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
    ];

    for (const next of sequence) {
      await runPostTurnMemorySync(
        {
          agentId: "agent-dedupe",
          noticeTracker: tracker,
          emitWarning: (text) => {
            warnings.push(text);
          },
        },
        {
          syncRepo: async () => next,
          listRepositories: async () => [],
        },
      );
    }

    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain("503 attempt 1");
    expect(warnings[1]).toContain("401 after recovery");
    expect(warnings[2]).toContain("500 after update");
    expect(warnings[3]).toContain("timeout after clean");
    for (const warning of warnings) {
      expect(warning).toContain("push_failed");
      expect(warning).not.toContain("<system-reminder>");
    }
  });

  test("emits repair_gave_up once per repair signature and re-emits when failure kind or signature changes or after recovery", async () => {
    const tracker = createMemorySyncNoticeTracker();
    const warnings: string[] = [];
    const sequence: MemorySyncResult[] = [
      {
        status: "push_failed",
        summary: "network down",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "repair_gave_up",
        summary: "conflict on head A",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:aaaaaaa",
      },
      {
        status: "repair_gave_up",
        summary: "conflict on head A again",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:aaaaaaa",
      },
      {
        status: "repair_gave_up",
        summary: "conflict on head B",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:bbbbbbb",
      },
      {
        status: "clean",
        summary: "No pending changes",
        repoDir: "/tmp/memory",
        localOnly: false,
      },
      {
        status: "repair_gave_up",
        summary: "conflict on head B after recovery",
        repoDir: "/tmp/memory",
        localOnly: false,
        repairSignature: "conflict:bbbbbbb",
      },
    ];

    for (const next of sequence) {
      await runPostTurnMemorySync(
        {
          agentId: "agent-repair-state",
          noticeTracker: tracker,
          emitWarning: (text) => {
            warnings.push(text);
          },
        },
        {
          syncRepo: async () => next,
          listRepositories: async () => [],
        },
      );
    }

    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain("push_failed");
    expect(warnings[1]).toContain("repair_gave_up");
    expect(warnings[1]).toContain("head A");
    expect(warnings[2]).toContain("head B");
    expect(warnings[3]).toContain("head B after recovery");
  });

  test("tracks primary and multiple attached shared repositories independently including rejected shared syncs", async () => {
    __testSetBackend({
      capabilities: { remoteMemfs: true, localMemfs: false },
    } as unknown as Backend);
    const tracker = createMemorySyncNoticeTracker();
    const warnings: string[] = [];

    let turn = 0;
    const syncRepo = async (
      params: SyncMemoryRepoParams,
    ): Promise<MemorySyncResult> => {
      const repoName = params.repository?.name;
      if (!repoName) {
        if (turn === 1) {
          return {
            status: "clean",
            summary: "clean",
            repoDir: "/tmp/memory",
            localOnly: false,
          };
        }
        return {
          status: "push_failed",
          summary: `primary fail turn ${turn}`,
          repoDir: "/tmp/memory",
          localOnly: false,
        };
      }
      if (repoName === "team-notes") {
        if (turn === 1) {
          throw new Error("team-notes rejection turn 1");
        }
        if (turn === 2) {
          return {
            status: "push_failed",
            summary: "team-notes still failing",
            repoDir: "/tmp/team-notes",
            localOnly: false,
            repositoryName: "team-notes",
          };
        }
        return {
          status: "pushed",
          summary: "team-notes recovered",
          repoDir: "/tmp/team-notes",
          localOnly: false,
          repositoryName: "team-notes",
        };
      }
      return {
        status: "repair_gave_up",
        summary: `design-docs gave up turn ${turn}`,
        repoDir: "/tmp/design-docs",
        localOnly: false,
        repositoryName: "design-docs",
        repairSignature: "conflict:1111111",
      };
    };

    const runTurn = async (n: number) => {
      turn = n;
      await runPostTurnMemorySync(
        {
          agentId: "agent-multi-repo",
          noticeTracker: tracker,
          emitWarning: (text) => {
            warnings.push(text);
          },
        },
        {
          syncRepo,
          listRepositories: async () => [
            {
              id: "repo-1",
              name: "team-notes",
              is_primary: false,
              permissions: "read_write",
            },
            {
              id: "repo-2",
              name: "design-docs",
              is_primary: false,
              permissions: "read_write",
            },
          ],
          getToken: async () => "test-token",
        },
      );
    };

    await runTurn(1);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"team-notes"');
    expect(warnings[0]).toContain("team-notes rejection turn 1");
    expect(warnings[1]).toContain('"design-docs"');
    expect(warnings[1]).toContain("repair_gave_up");

    await runTurn(2);
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toContain("primary fail turn 2");

    await runTurn(3);
    expect(warnings).toHaveLength(3);

    await runPostTurnMemorySync(
      {
        agentId: "agent-multi-repo",
        noticeTracker: tracker,
        emitWarning: (text) => {
          warnings.push(text);
        },
      },
      {
        syncRepo: async (params) => {
          if (params.repository?.name === "team-notes") {
            return {
              status: "push_failed",
              summary: "team-notes regressed",
              repoDir: "/tmp/team-notes",
              localOnly: false,
              repositoryName: "team-notes",
            };
          }
          if (params.repository?.name === "design-docs") {
            return {
              status: "repair_gave_up",
              summary: "design-docs still stuck",
              repoDir: "/tmp/design-docs",
              localOnly: false,
              repositoryName: "design-docs",
              repairSignature: "conflict:1111111",
            };
          }
          return {
            status: "push_failed",
            summary: "primary still failing",
            repoDir: "/tmp/memory",
            localOnly: false,
          };
        },
        listRepositories: async () => [
          {
            id: "repo-1",
            name: "team-notes",
            is_primary: false,
            permissions: "read_write",
          },
          {
            id: "repo-2",
            name: "design-docs",
            is_primary: false,
            permissions: "read_write",
          },
        ],
        getToken: async () => "test-token",
      },
    );

    expect(warnings).toHaveLength(4);
    expect(warnings[3]).toContain('"team-notes"');
    expect(warnings[3]).toContain("team-notes regressed");
  });

  test("surfaces blocked only when includeBlockedWarnings is true and ignores callers without emitWarning", async () => {
    const tracker = createMemorySyncNoticeTracker();
    const warnings: string[] = [];

    await runPostTurnMemorySync(
      {
        agentId: "agent-silent",
        noticeTracker: tracker,
      },
      {
        syncRepo: async () => ({
          status: "push_failed",
          summary: "silent listener run",
          repoDir: "/tmp/memory",
          localOnly: false,
        }),
        listRepositories: async () => [],
      },
    );

    await runPostTurnMemorySync(
      {
        agentId: "agent-silent",
        noticeTracker: tracker,
        emitWarning: (text) => {
          warnings.push(text);
        },
      },
      {
        syncRepo: async () => ({
          status: "push_failed",
          summary: "visible user run",
          repoDir: "/tmp/memory",
          localOnly: false,
        }),
        listRepositories: async () => [],
      },
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("visible user run");

    const blockedWarnings: string[] = [];
    await runPostTurnMemorySync(
      {
        agentId: "agent-blocked",
        noticeTracker: tracker,
        emitWarning: (text) => {
          blockedWarnings.push(text);
        },
      },
      {
        syncRepo: async () => ({
          status: "blocked",
          summary: "uncommitted overlap",
          repoDir: "/tmp/memory",
          localOnly: false,
        }),
        listRepositories: async () => [],
      },
    );
    expect(blockedWarnings).toHaveLength(0);

    await runPostTurnMemorySync(
      {
        agentId: "agent-blocked",
        noticeTracker: tracker,
        includeBlockedWarnings: true,
        emitWarning: (text) => {
          blockedWarnings.push(text);
        },
      },
      {
        syncRepo: async () => ({
          status: "blocked",
          summary: "uncommitted overlap",
          repoDir: "/tmp/memory",
          localOnly: false,
        }),
        listRepositories: async () => [],
      },
    );
    expect(blockedWarnings).toHaveLength(1);
    expect(blockedWarnings[0]).toContain("blocked");
  });

  test(
    "surfaces async repair_gave_up once without double-reporting on the next turn, and clears after later repair lands",
    async () => {
      const { live, remote, cloneOther } = makeSyncedFixture();
      commitFile(live, "note.md", "local version\n");
      const other = cloneOther();
      const firstRemoteSha = commitFile(other, "note.md", "remote version\n");
      git(other, ["push", "origin", "main"]);

      const tracker = createMemorySyncNoticeTracker();
      const warnings: string[] = [];
      const spawned: SpawnBackgroundSubagentTaskArgs[] = [];

      const runSync = () =>
        runPostTurnMemorySync(
          {
            agentId: "agent-async-repair",
            conversationId: "conv-1",
            noticeTracker: tracker,
            emitWarning: (text) => {
              warnings.push(text);
            },
          },
          {
            syncRepo: (params) =>
              syncMemoryRepo({
                ...params,
                repoDir: live,
                backend: REMOTE_BACKEND,
                token: "test-token",
                spawnRepair: (args) => {
                  spawned.push(args);
                },
              }),
            listRepositories: async () => [],
          },
        );

      await runSync();
      expect(spawned).toHaveLength(1);
      expect(warnings).toHaveLength(0);

      await spawned[0]?.onComplete?.({ success: true });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("repair_gave_up");
      expect(warnings[0]).not.toContain("<system-reminder>");

      await runSync();
      expect(warnings).toHaveLength(1);

      commitFile(other, "extra.md", "new remote commit\n");
      git(other, ["push", "origin", "main"]);

      await runSync();
      expect(spawned).toHaveLength(2);
      expect(warnings).toHaveLength(1);

      const worktreeDir = spawned[1]?.memoryScope?.primaryRoot;
      if (!worktreeDir) throw new Error("Expected second repair worktree");
      writeFileSync(
        join(worktreeDir, "note.md"),
        "resolved version\n",
        "utf-8",
      );
      git(worktreeDir, ["add", "note.md"]);
      git(worktreeDir, ["commit", "-m", "resolve conflict"]);

      await spawned[1]?.onComplete?.({ success: true });
      expect(git(remote, ["rev-parse", "main"])).toBe(
        git(live, ["rev-parse", "HEAD"]),
      );
      expect(warnings).toHaveLength(1);

      await runPostTurnMemorySync(
        {
          agentId: "agent-async-repair",
          noticeTracker: tracker,
          emitWarning: (text) => {
            warnings.push(text);
          },
        },
        {
          syncRepo: async () => ({
            status: "repair_gave_up",
            summary: "later conflict",
            repoDir: live,
            localOnly: false,
            repairSignature: `conflict:${firstRemoteSha}`,
          }),
          listRepositories: async () => [],
        },
      );
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toContain("later conflict");
    },
    process.platform === "win32" ? 45_000 : 15_000,
  );
});
