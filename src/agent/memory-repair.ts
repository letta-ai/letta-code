import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getMemoryConflictSummary, runGit } from "@/agent/memory-git";
import { getMemoryGitDir } from "@/agent/memory-git-dir";
import { withMemoryOperation } from "@/agent/memory-operation";
import {
  buildReflectionMemoryScope,
  cleanupMemoryWorktree,
  landMemoryWorktreeUnlocked,
  type ReflectionMemoryWorktree,
} from "@/agent/memory-worktree";
import { recompileAgentSystemPrompt } from "@/agent/modify";
import { getBackend } from "@/backend";
import {
  type SpawnBackgroundSubagentTaskArgs,
  spawnBackgroundSubagentTask,
} from "@/tools/impl/task";
import { debugLog, debugWarn } from "@/utils/debug";
import {
  getOwnProcessStartTime,
  isSameProcessRunning,
} from "@/utils/process-liveness";

const REPAIR_MARKER_FILE = "letta-memory-repair.json";

export type MemoryRepairKind = "conflict" | "invalid";

export interface MemoryRepairMarker {
  signature: string;
  pid: number;
  started?: string;
  state: "running" | "gave_up";
}

export type RepairClaimStatus = "claimed" | "running" | "gave_up";

export function formatRepairSignature(
  kind: MemoryRepairKind,
  remoteHead: string | null,
): string {
  return `${kind}:${remoteHead || "none"}`;
}

async function repairMarkerPath(liveDir: string): Promise<string> {
  return join(await getMemoryGitDir(liveDir), REPAIR_MARKER_FILE);
}

export async function readRepairMarkerUnlocked(
  liveDir: string,
): Promise<MemoryRepairMarker | null> {
  try {
    const raw = await readFile(await repairMarkerPath(liveDir), "utf-8");
    const parsed = JSON.parse(raw) as Partial<MemoryRepairMarker>;
    if (
      typeof parsed.signature !== "string" ||
      typeof parsed.pid !== "number" ||
      (parsed.state !== "running" && parsed.state !== "gave_up")
    ) {
      return null;
    }
    return {
      signature: parsed.signature,
      pid: parsed.pid,
      ...(typeof parsed.started === "string"
        ? { started: parsed.started }
        : {}),
      state: parsed.state,
    };
  } catch {
    return null;
  }
}

export async function checkAndClaimRepairMarkerUnlocked(
  liveDir: string,
  signature: string,
): Promise<RepairClaimStatus> {
  const existing = await readRepairMarkerUnlocked(liveDir);
  if (existing && existing.signature === signature) {
    if (existing.state === "gave_up") {
      return "gave_up";
    }
    if (
      existing.state === "running" &&
      (await isSameProcessRunning({
        pid: existing.pid,
        started: existing.started,
      }))
    ) {
      return "running";
    }
  }

  const started = await getOwnProcessStartTime();
  const next: MemoryRepairMarker = {
    signature,
    pid: process.pid,
    ...(started ? { started } : {}),
    state: "running",
  };
  await writeFile(
    await repairMarkerPath(liveDir),
    JSON.stringify(next),
    "utf-8",
  );
  return "claimed";
}

async function markRepairGaveUpUnlocked(
  liveDir: string,
  signature: string,
): Promise<boolean> {
  const existing = await readRepairMarkerUnlocked(liveDir);
  if (
    existing &&
    (existing.signature !== signature || existing.pid !== process.pid)
  ) {
    return false;
  }
  const started = await getOwnProcessStartTime();
  const next: MemoryRepairMarker = {
    signature,
    pid: process.pid,
    ...(started ? { started } : {}),
    state: "gave_up",
  };
  await writeFile(
    await repairMarkerPath(liveDir),
    JSON.stringify(next),
    "utf-8",
  );
  return true;
}

async function clearRepairMarkerUnlocked(
  liveDir: string,
  signature: string,
): Promise<void> {
  const existing = await readRepairMarkerUnlocked(liveDir);
  if (
    existing &&
    (existing.signature !== signature || existing.pid !== process.pid)
  ) {
    return;
  }
  await rm(await repairMarkerPath(liveDir), { force: true });
}

export interface LaunchMemoryRepairParams {
  agentId: string;
  conversationId?: string | null;
  liveDir: string;
  worktree: ReflectionMemoryWorktree;
  kind: MemoryRepairKind;
  remoteHead?: string | null;
  signature: string;
  summary: string;
  repositoryName?: string;
  actingUserId?: string | null;
  onLanded?: () => Promise<{ pushed?: boolean } | undefined>;
  onGaveUp?: (reason: string) => void | Promise<void>;
  onMemoryPushed?: () => void;
  recompile?: typeof recompileAgentSystemPrompt;
  spawn?: (args: SpawnBackgroundSubagentTaskArgs) => unknown;
}

function buildRepairDescription(
  kind: MemoryRepairKind,
  repositoryName?: string,
): string {
  const target = repositoryName
    ? `shared memory "${repositoryName}"`
    : "memory";
  return kind === "invalid"
    ? `Repair invalid committed ${target}`
    : `Repair ${target} Git conflict`;
}

function buildRepairPrompt(params: {
  kind: MemoryRepairKind;
  worktreeDir: string;
  summary: string;
  repositoryName?: string;
}): string {
  const target = params.repositoryName
    ? `attached shared-memory repository "${params.repositoryName}"`
    : "memory repository";
  if (params.kind === "invalid") {
    return [
      `Memory worktree: ${params.worktreeDir}`,
      "Use this exact worktree directory for all reads, edits, and commits. Commit but do not push.",
      "",
      `The committed tree in ${target} fails validation, usually because concurrent updates were combined. Make one new commit that brings the current tree within the limits while preserving its information: move detail out of oversized files and behind indexes instead of deleting it. Do not change or disable the limits, rewrite history, or perform unrelated edits. If the committed tree already passes validation, stop.`,
      "",
      `Reported status: ${params.summary}`,
    ].join("\n");
  }
  return [
    `Memory worktree: ${params.worktreeDir}`,
    "Use this exact worktree directory for all reads, edits, and commits. Commit the merge resolution but do not push.",
    "",
    `Repair only the existing Git merge conflict in ${target}. Do not perform unrelated edits or reorganization. If the conflict is already resolved and committed, stop.`,
    "",
    `Reported status: ${params.summary}`,
  ].join("\n");
}

export async function recompileMemoryPromptIfSupported(
  conversationId: string,
  agentId: string,
  recompile?: typeof recompileAgentSystemPrompt,
  logScope = "memory-repair",
): Promise<void> {
  try {
    if (recompile || getBackend().capabilities.promptRecompile) {
      await (recompile ?? recompileAgentSystemPrompt)(conversationId, agentId);
    }
  } catch (error) {
    debugWarn(
      logScope,
      `System prompt recompile failed after memory update: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function launchMemoryRepair(
  params: LaunchMemoryRepairParams,
): Promise<boolean> {
  const conversationId = params.conversationId ?? "default";
  const spawn = params.spawn ?? spawnBackgroundSubagentTask;

  const onComplete = async (completion: {
    success: boolean;
    error?: string;
  }): Promise<void> => {
    if (!completion.success) {
      debugWarn(
        "memory-repair",
        `Repair worker did not succeed for ${params.liveDir}: ${completion.error ?? "unknown error"}`,
      );
      await withMemoryOperation(params.liveDir, async () => {
        await clearRepairMarkerUnlocked(params.liveDir, params.signature);
        await cleanupMemoryWorktree(params.worktree, { force: true });
      }).catch(() => {});
      return;
    }

    let landed = false;
    let gaveUpReason: string | null = null;
    try {
      await withMemoryOperation(params.liveDir, async () => {
        const conflictSummary = await getMemoryConflictSummary(
          params.worktree.worktreeDir,
        );
        const { stdout: statusOut } = await runGit(
          params.worktree.worktreeDir,
          ["status", "--porcelain"],
        );
        if (conflictSummary || statusOut.trim().length > 0) {
          const detail = conflictSummary ?? "uncommitted files";
          debugWarn(
            "memory-repair",
            `Repair worker left unresolved state in ${params.worktree.worktreeDir}: ${detail}`,
          );
          const marked = await markRepairGaveUpUnlocked(
            params.liveDir,
            params.signature,
          );
          await cleanupMemoryWorktree(params.worktree, { force: true });
          if (marked) {
            gaveUpReason = `Repair worker left unresolved state: ${detail}`;
          }
          return;
        }

        if (params.kind === "conflict" && params.remoteHead) {
          let mergedRemote = false;
          try {
            await runGit(params.worktree.worktreeDir, [
              "merge-base",
              "--is-ancestor",
              params.remoteHead,
              "HEAD",
            ]);
            mergedRemote = true;
          } catch {
            mergedRemote = false;
          }
          if (!mergedRemote) {
            debugWarn(
              "memory-repair",
              `Repair worker did not merge ${params.remoteHead.slice(0, 7)} in ${params.worktree.worktreeDir}`,
            );
            const marked = await markRepairGaveUpUnlocked(
              params.liveDir,
              params.signature,
            );
            await cleanupMemoryWorktree(params.worktree, { force: true });
            if (marked) {
              gaveUpReason = `Repair worker did not merge ${params.remoteHead.slice(0, 7)}.`;
            }
            return;
          }
        }

        const landResult = await landMemoryWorktreeUnlocked(params.worktree, {
          mergeMessage: "merge(memory): integrate repaired memory",
          validate: true,
          cleanupOnFailure: true,
        });

        if (landResult.status === "invalid") {
          debugWarn(
            "memory-repair",
            `Repair worker tree still fails validation for ${params.liveDir}: ${landResult.summary}`,
          );
          const marked = await markRepairGaveUpUnlocked(
            params.liveDir,
            params.signature,
          );
          if (marked) {
            gaveUpReason = `Repair worker tree still fails validation: ${landResult.summary}`;
          }
          return;
        }

        if (landResult.status !== "landed") {
          debugLog(
            "memory-repair",
            `Repair land deferred (${landResult.status}) for ${params.liveDir}: ${landResult.summary}`,
          );
          await clearRepairMarkerUnlocked(params.liveDir, params.signature);
          return;
        }

        await clearRepairMarkerUnlocked(params.liveDir, params.signature);
        landed = true;
      });
    } catch (error) {
      debugWarn(
        "memory-repair",
        `Repair completion failed for ${params.liveDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await withMemoryOperation(params.liveDir, async () => {
        await clearRepairMarkerUnlocked(params.liveDir, params.signature);
        await cleanupMemoryWorktree(params.worktree, { force: true });
      }).catch(() => {});
      return;
    }

    if (gaveUpReason) {
      try {
        await params.onGaveUp?.(gaveUpReason);
      } catch (error) {
        debugWarn(
          "memory-repair",
          `Repair gave-up notification failed for ${params.liveDir}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return;
    }

    if (!landed) return;

    if (params.onLanded) {
      try {
        const postLand = await params.onLanded();
        if (postLand?.pushed) {
          params.onMemoryPushed?.();
        }
      } catch (error) {
        debugWarn(
          "memory-repair",
          `Post-repair sync failed for ${params.liveDir}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    if (!params.repositoryName) {
      await recompileMemoryPromptIfSupported(
        conversationId,
        params.agentId,
        params.recompile,
      );
    }
  };

  try {
    spawn({
      subagentType: "memory",
      description: buildRepairDescription(params.kind, params.repositoryName),
      prompt: buildRepairPrompt({
        kind: params.kind,
        worktreeDir: params.worktree.worktreeDir,
        summary: params.summary,
        repositoryName: params.repositoryName,
      }),
      silentCompletion: true,
      emitCompletionNotification: false,
      parentScope: {
        agentId: params.agentId,
        conversationId,
      },
      memoryScope: buildReflectionMemoryScope(params.worktree),
      actingUserId: params.actingUserId,
      onComplete,
    });
    return true;
  } catch (error) {
    debugWarn(
      "memory-repair",
      `Could not launch repair worker for ${params.liveDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await withMemoryOperation(params.liveDir, async () => {
      await clearRepairMarkerUnlocked(params.liveDir, params.signature);
      await cleanupMemoryWorktree(params.worktree, { force: true });
    }).catch(() => {});
    return false;
  }
}
