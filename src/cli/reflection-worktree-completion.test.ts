import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimMemoryOperation } from "@/agent/memory-operation";
import {
  createReflectionMemoryWorktree,
  type ReflectionMemoryWorktree,
} from "@/agent/memory-worktree";
import {
  clearAutomaticReflectionSuppression,
  finalizeReflectionMemoryWorktreeLaunch,
  isAutomaticReflectionSuppressed,
} from "@/cli/helpers/reflection-launcher";
import { telemetry } from "@/telemetry";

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

beforeEach(() => {
  clearAutomaticReflectionSuppression("agent-test");
  telemetry.cleanup();
  telemetryState.events = [];
  telemetry.drain = mock(async () => {});
  delete process.env.DO_NOT_TRACK;
  process.env.LETTA_CODE_TELEM = "1";
  tempDir = mkdtempSync(join(tmpdir(), "reflection-completion-"));
  memoryDir = join(tempDir, "agent", "memory");
  git(tempDir, ["init", "-b", "main", memoryDir]);
  git(memoryDir, ["config", "core.autocrlf", "false"]);
  git(memoryDir, ["config", "core.eol", "lf"]);
  writeParentMemoryFile("persona.md", "base\n");
  git(memoryDir, ["add", "persona.md"]);
  git(memoryDir, ["commit", "-m", "init"]);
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
  test("explicit integration can edit, commit, and merge in its conversation", async () => {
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
        git(memoryDir, [
          "merge",
          worktree.branchName,
          "-m",
          "merge reflection",
        ]);
        return {
          success: true,
          conversationId: "conv-review",
        };
      },
    });

    expect(result.integration.status).toBe("merged");
    expect(result.integration.commitCount).toBe(2);
    expect(result.integrationConversationId).toBe("conv-review");
    expect(updateIntegrationConversation).toHaveBeenCalledWith("conv-review", {
      summary: "Reflection integration (reflection agent-reflection-test)",
      archived: true,
    });
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("explicit integration pushes its merge from the lease holder", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    const synced: string[] = [];
    let worktreeGoneAtSync = false;
    let leaseFreeAtSync = false;
    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => {
        git(memoryDir, [
          "merge",
          "--no-ff",
          worktree.branchName,
          "-m",
          "merge reflection",
        ]);
        return { success: true, conversationId: "conv-review" };
      },
      syncIntegratedMemory: async (agentId, options) => {
        synced.push(`${agentId}:${options?.memoryDir}`);
        worktreeGoneAtSync = !existsSync(worktree.worktreeDir);
        const release = await claimMemoryOperation(memoryDir);
        leaseFreeAtSync = release !== null;
        await release?.();
        return {
          status: "pushed",
          summary: "Pushed",
        };
      },
    });

    expect(result.integration.status).toBe("merged");
    expect(synced).toEqual([`agent-test:${memoryDir}`]);
    expect(worktreeGoneAtSync).toBe(true);
    expect(leaseFreeAtSync).toBe(true);
  });

  test("explicit integration failure cleans up for transcript retry", async () => {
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
      runExplicitIntegration: async () => ({
        success: false,
        error: "integration interrupted",
        conversationId: "conv-review",
      }),
    });

    expect(result.integration.status).toBe("failed");
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toContain("integration interrupted");
    expect(result.completionMessage).toContain("transcript can be retried");
    expect(existsSync(worktree.worktreeDir)).toBe(false);
    expect(updateIntegrationConversation).not.toHaveBeenCalled();
    expect(telemetryState.events).toHaveLength(1);
  });

  test("verified agent merge succeeds even if its process reports an error", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => {
        git(memoryDir, [
          "merge",
          worktree.branchName,
          "-m",
          "merge reflection",
        ]);
        return { success: false, error: "output stream closed" };
      },
    });

    expect(result.integration.status).toBe("merged");
    expect(result.completionSuccess).toBe(true);
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("explicit integration cleans up uncommitted edits for retry", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => {
        writeFileSync(join(worktree.worktreeDir, "reflection.md"), "dirty\n");
        return { success: true };
      },
    });

    expect(result.integration.status).toBe("dirty_uncommitted");
    expect(result.integration.summary).toContain("uncommitted changes");
    expect(result.completionSuccess).toBe(false);
    expect(existsSync(worktree.worktreeDir)).toBe(false);
    expect(telemetryState.events).toHaveLength(1);
  });

  test("explicit integration cleans up when the agent did not merge", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(join(worktree.worktreeDir, "reflection.md"), "draft\n");
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);

    const result = await finalizeLaunch(worktree, true, {
      mergePolicy: "explicit",
      runExplicitIntegration: async () => ({ success: true }),
    });

    expect(result.integration.status).toBe("failed");
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toContain("did not merge");
    expect(existsSync(worktree.worktreeDir)).toBe(false);
  });

  test("non-overlapping uncommitted file in parent does not block reflection landing", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(
      join(worktree.worktreeDir, "reflection.md"),
      "dream\n",
      "utf-8",
    );
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);
    writeParentMemoryFile("parent-dirty.md", "dirty\n");

    const result = await finalizeLaunch(worktree, true);

    expect(result.integration.status).toBe("merged");
    expect(result.completionSuccess).toBe(true);
    expect(existsSync(join(memoryDir, "reflection.md"))).toBe(true);
    expect(existsSync(join(memoryDir, "parent-dirty.md"))).toBe(true);
  });

  test("overlapping uncommitted parent edit cleans up as parent_dirty and leaves transcript retryable", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    writeFileSync(
      join(worktree.worktreeDir, "reflection.md"),
      "dream\n",
      "utf-8",
    );
    git(worktree.worktreeDir, ["add", "reflection.md"]);
    git(worktree.worktreeDir, ["commit", "-m", "reflection"]);
    writeParentMemoryFile("reflection.md", "uncommitted parent edit\n");

    const result = await finalizeLaunch(worktree, true);

    expect(result.integration.status).toBe("parent_dirty");
    expect(result.integration.summary).toContain(
      "parent memory repo had uncommitted changes",
    );
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toBe(
      "Tried to reflect, but parent memory had uncommitted changes; will retry later.",
    );

    const event = telemetryState.events.find(
      (entry) => entry.type === "reflection_worktree_cleanup",
    );
    expect(telemetryState.events).toHaveLength(1);
    expect(event?.data).toMatchObject({
      outcome: "parent_dirty",
      integration_status: "parent_dirty",
      trigger_source: "manual",
      subagent_id: "agent-reflection-test",
      conversation_id: "conv-test",
      reflection_worktree_id: worktree.id,
      commit_count: 1,
      model: "reflection-model",
    });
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

  test("failed reflection retries transcript with failed update message", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });

    const result = await finalizeLaunch(worktree, false);

    expect(result.integration.status).toBe("failed");
    expect(result.integration.summary).toContain(
      "subagent did not complete successfully",
    );
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toBe(
      "Tried to reflect, but memory updates were not completed cleanly; will retry later.",
    );
    expect(telemetryState.events).toHaveLength(1);
    expect(telemetryState.events[0]?.data).toMatchObject({
      outcome: "subagent_failed",
      integration_status: "failed",
      reflection_worktree_id: worktree.id,
      commit_count: 0,
    });
  });

  test.each([
    [
      "Letta",
      "Subagent process exited with code 71\nsandbox-exec: execvp() of 'letta' failed: No such file or directory",
    ],
    [
      "Node",
      "Subagent process exited with code 127\nenv: node: No such file or directory",
    ],
  ])(
    "missing %s keeps reflection retryable with runtime guidance",
    async (executable, subagentError) => {
      const worktree = await createReflectionMemoryWorktree({
        parentMemoryDir: memoryDir,
      });
      const result = await finalizeLaunch(worktree, false, { subagentError });

      expect(result.integration.status).toBe("failed");
      expect(result.completionSuccess).toBe(false);
      expect(result.completionMessage).toBe(
        `Reflection failed: ${executable} executable was not found. Reinstall or update Letta/Node, or fix the local runtime PATH before running /reflect. Will retry later.`,
      );
      expect(isAutomaticReflectionSuppressed("agent-test")).toBe(false);
      expect(existsSync(worktree.worktreeDir)).toBe(false);
      expect(telemetryState.events[0]?.data).toMatchObject({
        outcome: "subagent_failed",
        integration_status: "failed",
        commit_count: 0,
      });
    },
  );

  test.each([
    "Subagent process exited with code 71",
    "Subagent process exited with code 127",
    "env: python: No such file or directory",
    "sandbox-exec: execvp() of 'letta' failed: Permission denied",
  ])(
    "unrelated process failure retains generic retry: %s",
    async (subagentError) => {
      const worktree = await createReflectionMemoryWorktree({
        parentMemoryDir: memoryDir,
      });
      const result = await finalizeLaunch(worktree, false, { subagentError });

      expect(result.completionSuccess).toBe(false);
      expect(result.completionMessage).toBe(
        "Tried to reflect, but memory updates were not completed cleanly; will retry later.",
      );
      expect(isAutomaticReflectionSuppressed("agent-test")).toBe(false);
    },
  );

  test("failed reflection surfaces a model configuration error", async () => {
    const worktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });

    const result = await finalizeLaunch(worktree, false, {
      subagentError:
        '400 {"error":"Model handle not found: openai-proxy/deepseek-v4-flash"}',
    });

    expect(result.integration.status).toBe("failed");
    expect(result.completionSuccess).toBe(false);
    expect(result.completionMessage).toBe(
      'Reflection failed: Model handle "openai-proxy/deepseek-v4-flash" was not found. Automatic reflection is paused until the model configuration changes; use /reflect to retry.',
    );
  });

  test("a transient manual retry does not clear model configuration suppression", async () => {
    const configurationWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    await finalizeLaunch(configurationWorktree, false, {
      subagentError:
        '400 {"error":"Model handle not found: openai-proxy/deepseek-v4-flash"}',
    });
    expect(isAutomaticReflectionSuppressed("agent-test")).toBe(true);

    const transientWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    const result = await finalizeLaunch(transientWorktree, false, {
      subagentError: "Connection error.",
    });

    expect(result.completionMessage).toBe(
      "Tried to reflect, but memory updates were not completed cleanly; will retry later.",
    );
    expect(isAutomaticReflectionSuppressed("agent-test")).toBe(true);
  });

  test("a successful manual retry resumes automatic reflection", async () => {
    const configurationWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    await finalizeLaunch(configurationWorktree, false, {
      subagentError:
        '400 {"error":"Model handle not found: openai-proxy/deepseek-v4-flash"}',
    });
    expect(isAutomaticReflectionSuppressed("agent-test")).toBe(true);

    const successfulWorktree = await createReflectionMemoryWorktree({
      parentMemoryDir: memoryDir,
    });
    const result = await finalizeLaunch(successfulWorktree, true);

    expect(result.completionSuccess).toBe(true);
    expect(isAutomaticReflectionSuppressed("agent-test")).toBe(false);
  });
});
