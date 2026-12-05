import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMemoryConflictSummary } from "@/agent/memory-git";
import { claimMemoryOperation } from "@/agent/memory-operation";
import { syncMemoryRepo } from "@/agent/memory-sync";
import {
  createReflectionMemoryWorktree,
  type ReflectionMemoryWorktree,
} from "@/agent/memory-worktree";
import {
  clearAutomaticReflectionSuppression,
  finalizeReflectionMemoryWorktreeLaunch,
} from "@/cli/helpers/reflection-launcher";
import { telemetry } from "@/telemetry";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";

const REMOTE_BACKEND = {
  capabilities: { remoteMemfs: true, localMemfs: false },
};

let tempDir: string;
let memoryDir: string;
const originalDoNotTrack = process.env.DO_NOT_TRACK;
const originalLettaCodeTelem = process.env.LETTA_CODE_TELEM;
const originalTelemetryDrain = telemetry.drain;
const telemetryState = telemetry as unknown as {
  events: Array<{
    type: string;
    data: Record<string, unknown>;
  }>;
};

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf-8",
  });
}

function writeParentMemoryFile(relativePath: string, content: string): void {
  writeFileSync(join(memoryDir, relativePath), content, "utf-8");
}

async function finalizeLaunch(
  worktree: ReflectionMemoryWorktree,
  subagentSuccess: boolean,
  overrides: Partial<
    Parameters<typeof finalizeReflectionMemoryWorktreeLaunch>[0]
  > = {},
) {
  return await finalizeReflectionMemoryWorktreeLaunch({
    worktree,
    subagentSuccess,
    subagentError: subagentSuccess ? undefined : "subagent failed",
    agentId: "agent-test",
    conversationId: "conv-test",
    subagentAgentId: "agent-reflection-test",
    model: "reflection-model",
    telemetryContext: { triggerSource: "manual" },
    recompileByConversation: new Map(),
    recompileQueuedByConversation: new Set(),
    updateIntegrationConversation: async () => {},
    ...overrides,
  });
}

let template: string;
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "rc-"));
  git(template, ["init", "-b", "main"]);
  git(template, ["config", "core.autocrlf", "false"]);
  git(template, ["config", "core.eol", "lf"]);
  writeFileSync(join(template, "persona.md"), "base\n");
  git(template, ["add", "persona.md"]);
  git(template, ["commit", "-m", "init"]);
});
afterAll(() => removeTestDirWithLockRetry(template));

beforeEach(() => {
  clearAutomaticReflectionSuppression("agent-test");
  telemetry.cleanup();
  telemetryState.events = [];
  telemetry.drain = mock(async () => {});
  delete process.env.DO_NOT_TRACK;
  process.env.LETTA_CODE_TELEM = "1";
  tempDir = mkdtempSync(join(tmpdir(), "reflection-completion-"));
  memoryDir = join(tempDir, "agent", "memory");
  cpSync(template, memoryDir, { recursive: true });
});

afterEach(() => {
  telemetry.drain = originalTelemetryDrain;
  if (originalDoNotTrack === undefined) {
    delete process.env.DO_NOT_TRACK;
  } else {
    process.env.DO_NOT_TRACK = originalDoNotTrack;
  }
  if (originalLettaCodeTelem === undefined) {
    delete process.env.LETTA_CODE_TELEM;
  } else {
    process.env.LETTA_CODE_TELEM = originalLettaCodeTelem;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe("reflection worktree completion messaging", () => {
  test("explicit integration edits in the worktree and lets the harness land into live memory", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    const updateIntegrationConversation = mock(async () => {});
    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      updateIntegrationConversation,
      runExplicitIntegration: async () => {
        writeFileSync(
          join(worktree.worktreeDir, "reflection.md"),
          "reviewed\n",
        );
        git(worktree.worktreeDir, ["add", "reflection.md"]);
        git(worktree.worktreeDir, ["commit", "-m", "review reflection"]);
        return {
          success: true,
          conversationId: "conv-review",
        };
      },
    });

    expect(result.integration.status).toBe("merged");
    expect(result.integration.commitCount).toBe(2);
    expect(readFileSync(join(memoryDir, "reflection.md"), "utf-8")).toBe(
      "reviewed\n",
    );
    expect(result.integrationConversationId).toBe("conv-review");
    expect(updateIntegrationConversation).toHaveBeenCalledWith("conv-review", {
      summary: "Reflection integration (reflection agent-reflection-test)",
      archived: true,
    });
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("explicit integration does not hold the memory lock while running and merges concurrent live commits", async () => {
    const remoteDir = join(tempDir, "remote.git");
    git(tempDir, ["init", "--bare", "-b", "main", remoteDir]);
    git(memoryDir, ["remote", "add", "origin", remoteDir]);
    git(memoryDir, ["push", "-q", "-u", "origin", "main"]);
    git(remoteDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);

    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseIntegration!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseIntegration = resolve;
    });

    const pending = finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      syncIntegratedMemory: async () => ({
        status: "pushed",
        summary: "Pushed",
      }),
      runExplicitIntegration: async () => {
        markEntered();
        await gate;
        writeFileSync(
          join(worktree.worktreeDir, "reflection.md"),
          "reviewed\n",
        );
        git(worktree.worktreeDir, ["add", "reflection.md"]);
        git(worktree.worktreeDir, ["commit", "-m", "review reflection"]);
        return { success: true, conversationId: "conv-review" };
      },
    });

    await entered;

    const release = await claimMemoryOperation(memoryDir);
    expect(release).not.toBeNull();
    await release?.();

    writeParentMemoryFile("foreground.md", "mid-integration\n");
    git(memoryDir, ["add", "foreground.md"]);
    git(memoryDir, ["commit", "-m", "foreground update"]);
    const foregroundSha = git(memoryDir, ["rev-parse", "HEAD"]).trim();

    const syncResult = await syncMemoryRepo({
      agentId: "agent-test",
      repoDir: memoryDir,
      backend: REMOTE_BACKEND,
      token: "test-token",
    });
    expect(syncResult.status).toBe("pushed");
    expect(git(remoteDir, ["rev-parse", "main"]).trim()).toBe(foregroundSha);

    releaseIntegration();
    const result = await pending;

    expect(result.integration.status).toBe("merged");
    expect(result.completionSuccess).toBe(true);
    expect(readFileSync(join(memoryDir, "reflection.md"), "utf-8")).toBe(
      "reviewed\n",
    );
    expect(readFileSync(join(memoryDir, "foreground.md"), "utf-8")).toBe(
      "mid-integration\n",
    );
    expect(git(memoryDir, ["rev-parse", "HEAD^1"]).trim()).toBe(foregroundSha);
    expect(git(memoryDir, ["status", "--porcelain"]).trim()).toBe("");
    expect(await getMemoryConflictSummary(memoryDir)).toBeNull();
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("concurrent conflicting commit on live main during explicit integration fails cleanly without leaving live mid-merge", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "persona.md"), "reflection\n");
    git(worktree.worktreeDir, ["add", "persona.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseIntegration!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseIntegration = resolve;
    });

    const pending = finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => {
        markEntered();
        await gate;
        writeFileSync(
          join(worktree.worktreeDir, "persona.md"),
          "reviewed reflection\n",
        );
        git(worktree.worktreeDir, ["add", "persona.md"]);
        git(worktree.worktreeDir, ["commit", "-m", "review reflection"]);
        return { success: true, conversationId: "conv-review" };
      },
    });

    await entered;
    writeParentMemoryFile("persona.md", "concurrent main\n");
    git(memoryDir, ["add", "persona.md"]);
    git(memoryDir, ["commit", "-m", "concurrent main edit"]);
    const concurrentSha = git(memoryDir, ["rev-parse", "HEAD"]).trim();

    releaseIntegration();
    const result = await pending;

    expect(result.integration.status).toBe("merge_conflict");
    expect(result.completionSuccess).toBe(false);
    expect(git(memoryDir, ["rev-parse", "HEAD"]).trim()).toBe(concurrentSha);
    expect(readFileSync(join(memoryDir, "persona.md"), "utf-8")).toBe(
      "concurrent main\n",
    );
    expect(git(memoryDir, ["status", "--porcelain"]).trim()).toBe("");
    expect(await getMemoryConflictSummary(memoryDir)).toBeNull();
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("explicit integration preserves overlapping uncommitted parent edits as parent_dirty", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);
    writeParentMemoryFile("reflection.md", "uncommitted parent edit\n");

    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => ({ success: true }),
    });

    expect(result.integration.status).toBe("parent_dirty");
    expect(result.completionSuccess).toBe(false);
    expect(readFileSync(join(memoryDir, "reflection.md"), "utf-8")).toBe(
      "uncommitted parent edit\n",
    );
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("parent merge conflict cleans up and leaves the transcript retryable", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(
      join(worktree.worktreeDir, "persona.md"),
      "reflection\n",
      "utf-8",
    );
    git(worktree.worktreeDir, ["add", "persona.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);
    writeParentMemoryFile("persona.md", "parent\n");
    git(memoryDir, ["add", "persona.md"]);
    git(memoryDir, ["commit", "-m", "parent"]);

    const result = await finalizeLaunch(worktree, true);

    expect(result.integration.status).toBe("merge_conflict");
    expect(result.integration.summary).toContain("conflicted");
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toBe(
      "Tried to reflect, but memory updates conflicted with newer changes; will retry later.",
    );

    const event = telemetryState.events.find(
      (entry) => entry.type === "reflection_worktree_cleanup",
    );
    expect(telemetryState.events).toHaveLength(1);
    expect(event?.data).toMatchObject({
      outcome: "merge_conflict",
      integration_status: "merge_conflict",
      trigger_source: "manual",
      subagent_id: "agent-reflection-test",
      conversation_id: "conv-test",
      reflection_worktree_id: worktree.id,
      commit_count: 1,
      model: "reflection-model",
    });
  });

  test("dirty reflection worktree retries transcript with dirty message", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "scratch.md"), "dirty\n", "utf-8");

    const result = await finalizeLaunch(worktree, true);

    expect(result.integration.status).toBe("dirty_uncommitted");
    expect(result.integration.summary).toContain("uncommitted changes");
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toBe(
      "Tried to reflect, but memory changes were not committed cleanly; will retry later.",
    );
    expect(telemetryState.events).toHaveLength(1);
    expect(telemetryState.events[0]?.data).toMatchObject({
      outcome: "reflection_worktree_dirty",
      integration_status: "dirty_uncommitted",
      reflection_worktree_id: worktree.id,
      commit_count: 0,
    });
  });
});
