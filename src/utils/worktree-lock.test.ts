import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { removeTestDir } from "@/test-utils/test-fs";
import { getOwnProcessStartTime } from "@/utils/process-liveness";
import {
  acquireWorktreeLock,
  LOCK_FILENAME,
  releaseWorktreeLock,
  type WorktreeLock,
} from "@/utils/worktree-lock";

describe("worktree-lock", () => {
  let gitDir: string;

  beforeEach(async () => {
    gitDir = await mkdtemp(path.join(tmpdir(), "letta-worktree-lock-"));
  });

  afterEach(async () => {
    await removeTestDir(gitDir);
  });

  test("reclaims a lock whose live pid was reused by another process", async () => {
    await writeFile(
      path.join(gitDir, LOCK_FILENAME),
      JSON.stringify({
        conversationId: "stale-conv",
        agentId: "agent-old",
        pid: process.pid,
        started: "1970-01-01",
        hostname: hostname(),
        acquiredAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const outcome = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner: { conversationId: "new-conv", agentId: "agent-new" },
    });

    expect(outcome.outcome).toBe("reclaimed");
    if (outcome.outcome !== "reclaimed") return;
    expect(outcome.lock.started).toBe(
      (await getOwnProcessStartTime()) ?? undefined,
    );
    const persisted = JSON.parse(
      await readFile(path.join(gitDir, LOCK_FILENAME), "utf-8"),
    ) as WorktreeLock;
    expect(persisted.conversationId).toBe("new-conv");
    expect(persisted.started).toBe(outcome.lock.started);
  });

  test("conflicts when a lock is held by a live process with matching start time", async () => {
    const started = await getOwnProcessStartTime();
    await writeFile(
      path.join(gitDir, LOCK_FILENAME),
      JSON.stringify({
        conversationId: "other-conv",
        agentId: "agent-other",
        pid: process.pid,
        ...(started ? { started } : {}),
        hostname: hostname(),
        acquiredAt: new Date().toISOString(),
      }),
    );

    const outcome = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner: { conversationId: "new-conv", agentId: "agent-new" },
    });

    expect(outcome.outcome).toBe("conflict");
  });

  test("preserves backward compatibility for legacy locks without started", async () => {
    await writeFile(
      path.join(gitDir, LOCK_FILENAME),
      JSON.stringify({
        conversationId: "legacy-conv",
        agentId: null,
        pid: process.pid,
        hostname: hostname(),
        acquiredAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const conflict = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner: { conversationId: "new-conv", agentId: "agent-new" },
    });
    expect(conflict.outcome).toBe("conflict");

    const child = Bun.spawn(
      [process.execPath, "-e", "console.log(process.pid)"],
      { stdout: "pipe" },
    );
    const deadPid = Number(await new Response(child.stdout).text());
    await child.exited;

    await writeFile(
      path.join(gitDir, LOCK_FILENAME),
      JSON.stringify({
        conversationId: "legacy-dead-conv",
        agentId: null,
        pid: deadPid,
        hostname: hostname(),
        acquiredAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const reclaimed = await acquireWorktreeLock({
      worktreeGitDir: gitDir,
      owner: { conversationId: "new-conv", agentId: "agent-new" },
    });
    expect(reclaimed.outcome).toBe("reclaimed");
  });

  test("distinguishes reused pid from reentrant lock when conversationId is null", async () => {
    await writeFile(
      path.join(gitDir, LOCK_FILENAME),
      JSON.stringify({
        conversationId: null,
        agentId: null,
        pid: process.pid,
        started: "1970-01-01",
        hostname: hostname(),
        acquiredAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const owner = { conversationId: null, agentId: null };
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
  });
});
