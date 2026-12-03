import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { listAttachedAgentRepositories } from "@/agent/attached-repositories";
import { getAuthToken } from "@/agent/memory-auth";
import { validateMemoryConstraintsHead } from "@/agent/memory-constraints-audit";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import {
  GIT_CLONE_TIMEOUT_MS,
  getGitRemoteUrl,
  getMemoryConflictSummary,
  getMemoryRepoDir,
  getRepositoryMountDir,
  getRepositoryRemoteUrl,
  isGitTimeoutError,
  prepareAttachedRepositoryForGitOps,
  prepareClonedMemoryRepo,
  prepareMemoryRepoForGitOps,
  recoverMemoryPullByResettingToRemote,
  redactGitAuthInText,
  runGit,
  runGitWithRetry,
  validateAgentRepositoryName,
} from "@/agent/memory-git";
import {
  abortUnfinishedLiveOperationPreservingEdits,
  getPrimaryMemoryBranchBlocker,
  tryRevParse,
} from "@/agent/memory-live-abort";
import { claimMemoryOperation } from "@/agent/memory-operation";
import {
  checkAndClaimRepairMarkerUnlocked,
  formatRepairSignature,
  launchMemoryRepair,
  type MemoryRepairKind,
} from "@/agent/memory-repair";
import { summarizeMemorySyncFailure } from "@/agent/memory-sync-summary";
import {
  cleanupMemoryWorktree,
  createReflectionMemoryWorktreeUnlocked,
  landMemoryWorktreeUnlocked,
  type ReflectionMemoryWorktree,
  sweepAbandonedMemoryWorktrees,
} from "@/agent/memory-worktree";
import type { recompileAgentSystemPrompt } from "@/agent/modify";
import { resolveEffectiveAgentId } from "@/agent/subagents/ephemeral-subagent";
import { getBackend } from "@/backend";
import type { BackendCapabilities } from "@/backend/backend";
import type { SpawnBackgroundSubagentTaskArgs } from "@/tools/impl/task";
import {
  retainCheckouts,
  startCheckout,
  trackCheckoutDiscovery,
} from "@/utils/checkout-readiness";
import { debugLog, debugWarn } from "@/utils/debug";
import { withRepositoryCheckout } from "@/utils/repository-checkout";

export type MemorySyncStatus =
  | "skipped"
  | "clean"
  | "pushed"
  | "updated"
  | "push_failed"
  | "blocked"
  | "repair_started"
  | "repair_running"
  | "repair_gave_up";

export interface MemorySyncResult {
  status: MemorySyncStatus;
  summary: string;
  repoDir: string;
  repositoryName?: string;
  localOnly: boolean;
  remoteChangesLanded?: boolean;
  repairSignature?: string;
}

export interface MemorySyncRepositoryTarget {
  name: string;
  permissions?: string;
  remoteUrl?: string;
}

export interface SyncMemoryRepoParams {
  agentId: string;
  conversationId?: string | null;
  repoDir?: string;
  repository?: MemorySyncRepositoryTarget;
  fetchFirst?: boolean;
  allowRepair?: boolean;
  waitForLock?: boolean;
  actingUserId?: string | null;
  onMemoryPushed?: () => void;
  onBackgroundResult?: (result: MemorySyncResult) => void | Promise<void>;
  backend?: {
    capabilities: Pick<BackendCapabilities, "remoteMemfs" | "localMemfs">;
  };
  token?: string;
  gitTimeoutMs?: number;
  claimOperation?: typeof claimMemoryOperation;
  spawnRepair?: (args: SpawnBackgroundSubagentTaskArgs) => unknown;
  recompile?: typeof recompileAgentSystemPrompt;
}

type HeadRemoteRelation =
  | "equal"
  | "behind"
  | "ahead"
  | "diverged"
  | "unrelated";

interface HeadRemoteComparison {
  relation: HeadRemoteRelation;
  ahead: number;
  behind: number;
  headSha: string | null;
  remoteSha: string | null;
}

const REMOTE_REF_MISSING_RE = /couldn't find remote ref/i;

async function compareHeadWithOriginMain(
  repoDir: string,
): Promise<HeadRemoteComparison> {
  const headSha = await tryRevParse(repoDir, "HEAD");
  const remoteSha = await tryRevParse(repoDir, "refs/remotes/origin/main");

  if (!headSha && !remoteSha) {
    return {
      relation: "equal",
      ahead: 0,
      behind: 0,
      headSha: null,
      remoteSha: null,
    };
  }
  if (!headSha && remoteSha) {
    return {
      relation: "behind",
      ahead: 0,
      behind: 1,
      headSha: null,
      remoteSha,
    };
  }
  if (headSha && !remoteSha) {
    const { stdout } = await runGit(repoDir, ["rev-list", "--count", "HEAD"]);
    const ahead = Number.parseInt(stdout.trim(), 10) || 0;
    return {
      relation: ahead > 0 ? "ahead" : "equal",
      ahead,
      behind: 0,
      headSha,
      remoteSha: null,
    };
  }
  if (headSha === remoteSha) {
    return {
      relation: "equal",
      ahead: 0,
      behind: 0,
      headSha,
      remoteSha,
    };
  }

  try {
    await runGit(repoDir, ["merge-base", "HEAD", "refs/remotes/origin/main"]);
  } catch {
    return {
      relation: "unrelated",
      ahead: 0,
      behind: 0,
      headSha,
      remoteSha,
    };
  }

  const { stdout } = await runGit(repoDir, [
    "rev-list",
    "--left-right",
    "--count",
    "HEAD...refs/remotes/origin/main",
  ]);
  const [aheadRaw, behindRaw] = stdout.trim().split(/\s+/);
  const ahead = Number.parseInt(aheadRaw ?? "0", 10) || 0;
  const behind = Number.parseInt(behindRaw ?? "0", 10) || 0;

  if (ahead === 0 && behind === 0) {
    return { relation: "equal", ahead: 0, behind: 0, headSha, remoteSha };
  }
  if (ahead === 0) {
    return { relation: "behind", ahead: 0, behind, headSha, remoteSha };
  }
  if (behind === 0) {
    return { relation: "ahead", ahead, behind: 0, headSha, remoteSha };
  }
  return { relation: "diverged", ahead, behind, headSha, remoteSha };
}

async function fetchOriginMain(
  repoDir: string,
  token: string,
  operation: string,
  timeoutMs?: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await runGitWithRetry(repoDir, ["fetch", "origin", "main"], token, {
      operation,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (REMOTE_REF_MISSING_RE.test(message)) {
      return { ok: true };
    }
    return { ok: false, error: message };
  }
}

interface DeferredRepairLaunch {
  worktree: ReflectionMemoryWorktree;
  kind: MemoryRepairKind;
  remoteHead: string | null;
  signature: string;
  summary: string;
}

export async function syncMemoryRepo(
  params: SyncMemoryRepoParams,
): Promise<MemorySyncResult> {
  const backend = params.backend ?? getBackend();
  const localOnly =
    backend.capabilities.localMemfs && !backend.capabilities.remoteMemfs;
  const repository = params.repository;
  const repoDir =
    params.repoDir ??
    (repository
      ? getRepositoryMountDir(params.agentId, repository.name)
      : getScopedMemoryFilesystemRoot(params.agentId));
  const readOnly = Boolean(
    repository && repository.permissions !== "read_write",
  );
  const fetchFirst = params.fetchFirst === true;
  const allowRepair = params.allowRepair !== false;
  const base = {
    repoDir,
    ...(repository ? { repositoryName: repository.name } : {}),
    localOnly,
  };

  if (!existsSync(join(repoDir, ".git"))) {
    return {
      ...base,
      status: "skipped",
      summary: repository
        ? `Shared repository "${repository.name}" is not mounted.`
        : "Memory repo is not initialized.",
    };
  }

  if (!backend.capabilities.remoteMemfs) {
    return {
      ...base,
      status: "skipped",
      summary: localOnly
        ? "Local backend MemFS has no Letta remote to sync."
        : "Active backend does not support remote MemFS sync.",
    };
  }

  if (readOnly && !fetchFirst) {
    return {
      ...base,
      status: "skipped",
      summary: `Shared repository "${repository?.name}" is read-only.`,
    };
  }

  const release = await (params.claimOperation ?? claimMemoryOperation)(
    repoDir,
    { wait: params.waitForLock === true },
  );
  if (!release) {
    return {
      ...base,
      status: "skipped",
      summary: "Memory operation lock is busy.",
    };
  }

  let deferredRepair: DeferredRepairLaunch | undefined;
  let result: MemorySyncResult;

  const pushRefspec = repository ? "HEAD:main" : "main";
  const label = repository ? `shared memory ${repository.name}` : "memory";

  try {
    const token = params.token ?? (await getAuthToken());
    if (repository) {
      const remoteUrl =
        repository.remoteUrl ??
        getRepositoryRemoteUrl(params.agentId, repository.name);
      await prepareAttachedRepositoryForGitOps({
        agentId: params.agentId,
        repositoryName: repository.name,
        directory: repoDir,
        remoteUrl,
        token,
      });
    } else {
      await prepareMemoryRepoForGitOps(repoDir, params.agentId, token);
    }

    await abortUnfinishedLiveOperationPreservingEdits(repoDir);
    if (!repository) {
      const summary = await getPrimaryMemoryBranchBlocker(repoDir);
      if (summary) return { ...base, status: "blocked", summary };
    }
    if (fetchFirst) {
      await sweepAbandonedMemoryWorktrees(repoDir).catch(() => 0);
      const fetched = await fetchOriginMain(
        repoDir,
        token,
        `fetch ${label}`,
        params.gitTimeoutMs,
      );
      if (!fetched.ok) {
        return {
          ...base,
          status: "push_failed",
          summary: fetched.error,
        };
      }
    }

    const fastForwardLive = async (): Promise<MemorySyncResult> => {
      try {
        await runGit(repoDir, [
          "merge",
          "--ff-only",
          "refs/remotes/origin/main",
        ]);
        return {
          ...base,
          status: "updated",
          summary: `Fast-forwarded ${label} to origin/main.`,
          remoteChangesLanded: true,
        };
      } catch (error) {
        return {
          ...base,
          status: "blocked",
          summary: `Uncommitted edits overlap incoming remote changes in ${label}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    };

    const prepareRepair = async (
      kind: MemoryRepairKind,
      remoteSha: string | null,
      summary: string,
      existingWorktree?: ReflectionMemoryWorktree,
    ): Promise<MemorySyncResult> => {
      if (!allowRepair) {
        if (existingWorktree) {
          await cleanupMemoryWorktree(existingWorktree, { force: true });
        }
        return {
          ...base,
          status: "push_failed",
          summary,
        };
      }

      const signature = formatRepairSignature(kind, remoteSha);
      const claim = await checkAndClaimRepairMarkerUnlocked(repoDir, signature);
      if (claim === "running") {
        if (existingWorktree) {
          await cleanupMemoryWorktree(existingWorktree, { force: true });
        }
        return {
          ...base,
          status: "repair_running",
          summary,
          repairSignature: signature,
        };
      }
      if (claim === "gave_up") {
        if (existingWorktree) {
          await cleanupMemoryWorktree(existingWorktree, { force: true });
        }
        return {
          ...base,
          status: "repair_gave_up",
          summary,
          repairSignature: signature,
        };
      }

      const worktree =
        existingWorktree ??
        (await createReflectionMemoryWorktreeUnlocked({
          parentMemoryDir: repoDir,
          label: "repair",
        }));
      deferredRepair = {
        worktree,
        kind,
        remoteHead: remoteSha,
        signature,
        summary,
      };
      return {
        ...base,
        status: "repair_started",
        summary,
        repairSignature: signature,
      };
    };

    const integrateDiverged = async (
      remoteSha: string | null,
    ): Promise<MemorySyncResult> => {
      if (readOnly) {
        return {
          ...base,
          status: "skipped",
          summary: `Shared repository "${repository?.name}" is read-only and has local commits.`,
        };
      }

      const worktree = await createReflectionMemoryWorktreeUnlocked({
        parentMemoryDir: repoDir,
        label: "sync",
      });

      let mergeSucceeded = false;
      try {
        await runGit(worktree.worktreeDir, [
          "merge",
          "refs/remotes/origin/main",
          "-m",
          "merge(memory): integrate remote updates",
        ]);
        mergeSucceeded = true;
      } catch {
        mergeSucceeded = false;
      }

      if (!mergeSucceeded) {
        const conflictSummary =
          (await getMemoryConflictSummary(worktree.worktreeDir)) ??
          `Merge with origin/main conflicted in ${label}.`;
        return prepareRepair("conflict", remoteSha, conflictSummary, worktree);
      }

      const validation = await validateMemoryConstraintsHead(
        worktree.worktreeDir,
      );
      if (!validation.valid) {
        return prepareRepair(
          "invalid",
          remoteSha,
          `Committed ${label} fails validation:\n${validation.output}`,
          worktree,
        );
      }

      const landed = await landMemoryWorktreeUnlocked(worktree, {
        validate: "on_merge",
        cleanupOnFailure: true,
      });
      if (landed.status === "blocked") {
        return {
          ...base,
          status: "blocked",
          summary: landed.summary,
        };
      }
      if (landed.status !== "landed") {
        return {
          ...base,
          status: "push_failed",
          summary: landed.summary,
        };
      }

      try {
        await runGitWithRetry(
          repoDir,
          ["push", "-u", "origin", pushRefspec],
          token,
          {
            operation: `push integrated ${label}`,
            ...(params.gitTimeoutMs !== undefined
              ? { timeoutMs: params.gitTimeoutMs }
              : {}),
          },
        );
        return {
          ...base,
          status: "pushed",
          summary: `Integrated remote updates and pushed ${label}.`,
          remoteChangesLanded: true,
        };
      } catch (pushError) {
        return {
          ...base,
          status: "push_failed",
          summary:
            pushError instanceof Error ? pushError.message : String(pushError),
          remoteChangesLanded: true,
        };
      }
    };

    const comparison = await compareHeadWithOriginMain(repoDir);

    if (comparison.relation === "unrelated") {
      if (fetchFirst) {
        try {
          const summary = await recoverMemoryPullByResettingToRemote(
            repoDir,
            token,
          );
          result = {
            ...base,
            status: "updated",
            summary,
            remoteChangesLanded: true,
          };
        } catch (error) {
          result = {
            ...base,
            status: "blocked",
            summary: error instanceof Error ? error.message : String(error),
          };
        }
      } else {
        result = {
          ...base,
          status: "push_failed",
          summary: `Local and remote ${label} histories are unrelated.`,
        };
      }
    } else if (comparison.relation === "equal") {
      result = {
        ...base,
        status: "clean",
        summary: `No pending ${label} changes to sync.`,
      };
    } else if (comparison.relation === "behind") {
      result = await fastForwardLive();
    } else if (comparison.relation === "diverged") {
      if (!fetchFirst) {
        const fetched = await fetchOriginMain(
          repoDir,
          token,
          `fetch ${label} before integrate`,
          params.gitTimeoutMs,
        );
        if (!fetched.ok) {
          result = {
            ...base,
            status: "push_failed",
            summary: fetched.error,
          };
        } else {
          const refreshed = await compareHeadWithOriginMain(repoDir);
          if (refreshed.relation === "equal") {
            result = {
              ...base,
              status: "clean",
              summary: `No pending ${label} changes to sync.`,
            };
          } else if (refreshed.relation === "behind") {
            result = await fastForwardLive();
          } else {
            result = await integrateDiverged(refreshed.remoteSha);
          }
        }
      } else {
        result = await integrateDiverged(comparison.remoteSha);
      }
    } else {
      if (readOnly) {
        result = {
          ...base,
          status: "skipped",
          summary: `Shared repository "${repository?.name}" is read-only with ${comparison.ahead} local commit(s).`,
        };
      } else {
        const validation = await validateMemoryConstraintsHead(repoDir);
        if (!validation.valid) {
          result = await prepareRepair(
            "invalid",
            comparison.remoteSha,
            `Committed ${label} fails validation:\n${validation.output}`,
          );
        } else {
          try {
            await runGitWithRetry(
              repoDir,
              ["push", "-u", "origin", pushRefspec],
              token,
              {
                operation: `push pending ${label}`,
                ...(params.gitTimeoutMs !== undefined
                  ? { timeoutMs: params.gitTimeoutMs }
                  : {}),
              },
            );
            result = {
              ...base,
              status: "pushed",
              summary: `Pushed ${comparison.ahead} pending ${label} commit(s).`,
            };
          } catch (pushError) {
            const pushMessage =
              pushError instanceof Error
                ? pushError.message
                : String(pushError);
            if (fetchFirst || isGitTimeoutError(pushError)) {
              result = {
                ...base,
                status: "push_failed",
                summary: pushMessage,
              };
            } else {
              const fetched = await fetchOriginMain(
                repoDir,
                token,
                `fetch ${label} after push failure`,
                params.gitTimeoutMs,
              );
              if (!fetched.ok) {
                result = {
                  ...base,
                  status: "push_failed",
                  summary: pushMessage,
                };
              } else {
                const afterFetch = await compareHeadWithOriginMain(repoDir);
                if (afterFetch.relation === "diverged") {
                  result = await integrateDiverged(afterFetch.remoteSha);
                } else if (afterFetch.relation === "behind") {
                  result = await fastForwardLive();
                } else if (afterFetch.relation === "equal") {
                  result = {
                    ...base,
                    status: "clean",
                    summary: `No pending ${label} changes to sync.`,
                  };
                } else {
                  result = {
                    ...base,
                    status: "push_failed",
                    summary: pushMessage,
                  };
                }
              }
            }
          }
        }
      }
    }
  } finally {
    await release();
  }

  if (deferredRepair) {
    const repairSignature = deferredRepair.signature;
    const launched = await launchMemoryRepair({
      agentId: params.agentId,
      conversationId: params.conversationId,
      liveDir: repoDir,
      worktree: deferredRepair.worktree,
      kind: deferredRepair.kind,
      remoteHead: deferredRepair.remoteHead,
      signature: repairSignature,
      summary: deferredRepair.summary,
      repositoryName: repository?.name,
      actingUserId: params.actingUserId,
      onMemoryPushed: params.onMemoryPushed,
      recompile: params.recompile,
      spawn: params.spawnRepair,
      onGaveUp: params.onBackgroundResult
        ? (reason) =>
            params.onBackgroundResult?.({
              ...base,
              status: "repair_gave_up",
              summary: reason,
              repairSignature,
            })
        : undefined,
      onLanded: async () => {
        const pushed = await syncMemoryRepo({
          ...params,
          fetchFirst: false,
          waitForLock: true,
        });
        await Promise.resolve(params.onBackgroundResult?.(pushed)).catch(
          () => {},
        );
        return { pushed: pushed.status === "pushed" };
      },
    });
    if (!launched) {
      return {
        ...base,
        status: "push_failed",
        summary: `Failed to launch memory repair worker: ${deferredRepair.summary}`,
      };
    }
  }

  return result;
}

export interface SyncAgentRepositoriesResult {
  mounted: number;
  skipped: number;
  failed: number;
  summaries: string[];
}

async function syncRepoMount(args: {
  agentId: string;
  repositoryName: string;
  permissions?: string;
  directory: string;
  remoteUrl: string;
  token: string;
}): Promise<void> {
  await withRepositoryCheckout(args.directory, async (directory, fresh) => {
    const mountArgs = {
      ...args,
      publishedDirectory: args.directory,
      directory,
    };
    if (fresh) {
      await runGitWithRetry(
        directory,
        ["clone", "--depth", "1", args.remoteUrl, "."],
        args.token,
        {
          operation: `clone repository ${args.repositoryName}`,
          timeoutMs: GIT_CLONE_TIMEOUT_MS,
        },
      );
      await prepareAttachedRepositoryForGitOps(mountArgs);
      return;
    }

    if (!existsSync(join(directory, ".git"))) {
      throw new Error(
        `repository mount path already exists and is not a git repository: ${args.directory}`,
      );
    }

    const result = await syncMemoryRepo({
      agentId: args.agentId,
      repoDir: directory,
      repository: {
        name: args.repositoryName,
        permissions: args.permissions,
        remoteUrl: args.remoteUrl,
      },
      fetchFirst: true,
      allowRepair: false,
      waitForLock: true,
      token: args.token,
      backend: {
        capabilities: {
          remoteMemfs: true,
          localMemfs: false,
        },
      },
    });
    if (
      result.status === "push_failed" ||
      result.status === "blocked" ||
      result.status === "repair_gave_up"
    ) {
      throw new Error(result.summary);
    }
  });
}

async function syncAttachedRepository(args: {
  agentId: string;
  repositoryName: string;
  permissions?: string;
  token: string;
}): Promise<string> {
  const repositoryName = validateAgentRepositoryName(args.repositoryName);
  const directory = getRepositoryMountDir(args.agentId, repositoryName);
  const remoteUrl = getRepositoryRemoteUrl(args.agentId, repositoryName);
  await startCheckout(
    args.agentId,
    directory,
    () =>
      syncRepoMount({
        agentId: args.agentId,
        repositoryName,
        permissions: args.permissions,
        directory,
        remoteUrl,
        token: args.token,
      }),
    true,
  );
  return `${repositoryName}: ${directory}`;
}

export async function syncAttachedAgentRepositories(
  agentId: string,
): Promise<SyncAgentRepositoriesResult> {
  let repositories: Awaited<ReturnType<typeof listAttachedAgentRepositories>> =
    [];
  let jobs: Promise<string>[] = [];
  try {
    const registered = trackCheckoutDiscovery(agentId, async () => {
      const effectiveAgentId = resolveEffectiveAgentId(agentId);
      repositories = await listAttachedAgentRepositories(effectiveAgentId);
      retainCheckouts(
        agentId,
        repositories.map((repository) =>
          getRepositoryMountDir(
            agentId,
            validateAgentRepositoryName(repository.name),
          ),
        ),
      );
      const token = await getAuthToken();
      jobs = repositories.map((repository) =>
        syncAttachedRepository({
          agentId,
          repositoryName: repository.name,
          permissions: repository.permissions,
          token,
        }),
      );
      for (const job of jobs) void job.catch(() => {});
    });
    await registered;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugWarn(
      "memfs-git",
      `Failed to list attached repositories for ${agentId}: ${message}`,
    );
    return {
      mounted: 0,
      skipped: 0,
      failed: 1,
      summaries: [
        `Failed to list attached repositories: ${summarizeMemorySyncFailure(message)}`,
      ],
    };
  }

  if (repositories.length === 0) {
    return { mounted: 0, skipped: 0, failed: 0, summaries: [] };
  }

  const results = await Promise.allSettled(jobs);

  const summaries: string[] = [];
  let mounted = 0;
  let failed = 0;

  for (let index = 0; index < results.length; index += 1) {
    const repository = repositories[index];
    if (!repository) continue;
    const result = results[index];
    if (!result) continue;
    if (result.status === "fulfilled") {
      mounted += 1;
      summaries.push(result.value);
    } else {
      failed += 1;
      const message =
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason);
      summaries.push(
        `${repository.name}: failed: ${summarizeMemorySyncFailure(message)}`,
      );
      debugWarn(
        "memfs-git",
        `Failed to sync attached repository ${repository.name}: ${message}`,
      );
    }
  }

  return { mounted, skipped: 0, failed, summaries };
}

export function startAttachedAgentRepositories(agentId: string): void {
  void syncAttachedAgentRepositories(agentId).catch((error) => {
    debugWarn(
      "memfs-git",
      `Background repository sync failed: ${String(error)}`,
    );
  });
}

export async function cloneMemoryRepo(agentId: string): Promise<void> {
  startAttachedAgentRepositories(agentId);
  const token = await getAuthToken();
  const url = getGitRemoteUrl(agentId);
  const publishedDir = getMemoryRepoDir(agentId);
  await withRepositoryCheckout(publishedDir, async (dir, fresh) => {
    if (fresh) {
      await runGitWithRetry(dir, ["clone", url, "."], token, {
        operation: "clone memory repo",
        timeoutMs: GIT_CLONE_TIMEOUT_MS,
      });
    } else if (!existsSync(join(dir, ".git"))) {
      const tmpDir = `${dir}-git-clone-tmp`;
      try {
        await rm(tmpDir, { recursive: true, force: true });
        await mkdir(tmpDir, { recursive: true });
        await runGitWithRetry(tmpDir, ["clone", url, "."], token, {
          operation: "clone memory repo (tmp migration)",
          timeoutMs: GIT_CLONE_TIMEOUT_MS,
        });

        await rename(join(tmpDir, ".git"), join(dir, ".git"));

        try {
          await runGit(dir, ["rev-parse", "--verify", "HEAD"], token);
          await runGit(dir, ["checkout", "--", "."], token);
        } catch (checkoutErr) {
          const msg =
            checkoutErr instanceof Error
              ? checkoutErr.message
              : String(checkoutErr);
          debugLog(
            "memfs-git",
            `Skipping checkout (likely empty remote, no HEAD yet): ${msg}`,
          );
        }

        debugLog("memfs-git", "Migrated existing memory directory to git repo");
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    await prepareClonedMemoryRepo(dir, agentId, token, publishedDir);
  });
}

export interface PullMemoryOptions {
  throwOnFailure?: boolean;
}

export async function pullMemory(
  agentId: string,
  options: PullMemoryOptions = {},
): Promise<{ updated: boolean; summary: string }> {
  startAttachedAgentRepositories(agentId);
  const result = await syncMemoryRepo({
    agentId,
    repoDir: getMemoryRepoDir(agentId),
    fetchFirst: true,
    allowRepair: false,
    waitForLock: true,
    backend: {
      capabilities: {
        remoteMemfs: true,
        localMemfs: false,
      },
    },
  });

  if (result.status === "clean") {
    return { updated: false, summary: "Already up to date" };
  }
  if (result.status === "updated" || result.remoteChangesLanded) {
    return { updated: true, summary: result.summary };
  }
  if (result.status === "pushed" || result.status === "skipped") {
    return { updated: false, summary: result.summary };
  }

  debugWarn("memfs-git", `Pull failed: ${redactGitAuthInText(result.summary)}`);
  const failureSummary = `Pull failed: ${summarizeMemorySyncFailure(result.summary)}`;
  if (options.throwOnFailure) {
    throw new Error(failureSummary);
  }
  return { updated: false, summary: failureSummary };
}
