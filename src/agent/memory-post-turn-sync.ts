import {
  type AttachedAgentRepository,
  listAttachedAgentRepositories,
} from "@/agent/attached-repositories";
import { getAuthToken } from "@/agent/memory-auth";
import { redactGitAuthInText } from "@/agent/memory-git";
import { recompileMemoryPromptIfSupported } from "@/agent/memory-repair";
import {
  type MemorySyncResult,
  type SyncMemoryRepoParams,
  syncMemoryRepo,
} from "@/agent/memory-sync";
import { summarizeMemorySyncFailure } from "@/agent/memory-sync-summary";
import type { recompileAgentSystemPrompt } from "@/agent/modify";
import { resolveEffectiveAgentId } from "@/agent/subagents/ephemeral-subagent";
import { isMemoryWorkerSession } from "@/agent/subagents/memory-worker-session";
import { getBackend } from "@/backend";
import { debugLog, debugWarn } from "@/utils/debug";

export const MEMORY_SYNC_WAIT_CAP_MS = 8_000;

export async function awaitMemorySyncBounded<T>(
  promise: Promise<T>,
  label: string,
  capMs = MEMORY_SYNC_WAIT_CAP_MS,
): Promise<T | "timed_out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed_out">((resolve) => {
    timer = setTimeout(() => resolve("timed_out"), capMs);
  });

  try {
    const settled = await Promise.race([promise, timeout]);
    if (settled === "timed_out") {
      debugLog(
        "memfs-git",
        `${label} still in flight after ${capMs}ms; continuing in background`,
      );
      promise.catch((error) => {
        debugWarn(
          "memfs-git",
          `${label} background sync failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return "timed_out";
    }
    return settled;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface MemorySyncNoticeOptions {
  includeBlocked?: boolean;
}

interface MemorySyncNotice {
  text: string;
  release(): void;
}

export interface MemorySyncNoticeTracker {
  evaluate(
    agentId: string,
    result: MemorySyncResult,
    options?: MemorySyncNoticeOptions,
  ): MemorySyncNotice | null;
  clear(repoKey?: string): void;
}

export interface RunPostTurnMemorySyncParams {
  agentId: string;
  conversationId?: string | null;
  actingUserId?: string | null;
  isEnabled?: (agentId: string) => boolean;
  emitWarning?: (
    text: string,
  ) => boolean | void | Promise<void> | { delivered: Promise<boolean> };
  includeBlockedWarnings?: boolean;
  noticeTracker?: MemorySyncNoticeTracker;
  onMemoryPushed?: () => void;
  debugLabel?: string;
}

export interface RunPostTurnMemorySyncDependencies {
  syncRepo?: (params: SyncMemoryRepoParams) => Promise<MemorySyncResult>;
  listRepositories?: (agentId: string) => Promise<AttachedAgentRepository[]>;
  getToken?: () => Promise<string>;
  recompile?: typeof recompileAgentSystemPrompt;
}

const DEBUG_WARN_STATUSES = new Set<MemorySyncResult["status"]>([
  "push_failed",
  "blocked",
  "repair_gave_up",
]);

const RECOVERY_STATUSES = new Set<MemorySyncResult["status"]>([
  "pushed",
  "updated",
  "clean",
]);

export function getMemorySyncRepoKey(
  agentId: string,
  result: Pick<MemorySyncResult, "repositoryName">,
): string {
  return result.repositoryName
    ? `${agentId}:shared:${result.repositoryName}`
    : `${agentId}:primary`;
}

export function formatMemorySyncWarning(result: MemorySyncResult): string {
  const summary = summarizeMemorySyncFailure(result.summary);
  const scope = result.repositoryName
    ? `Shared memory "${result.repositoryName}"`
    : "Memory";
  if (result.status === "push_failed") {
    return `${scope} sync failed (push_failed): ${summary}`;
  }
  if (result.status === "repair_gave_up") {
    return `${scope} automatic repair gave up (repair_gave_up): ${summary}`;
  }
  return `${scope} sync (${result.status}): ${summary}`;
}

function formatPlainSyncLine(result: MemorySyncResult): string {
  const scope = result.repositoryName
    ? `shared memory "${result.repositoryName}"`
    : "memory";
  return `${scope} sync (${result.status}): ${result.summary}`;
}

function getFailureStateKey(
  result: MemorySyncResult,
  includeBlocked: boolean,
): string | null {
  if (result.status === "push_failed") {
    return "push_failed";
  }
  if (result.status === "repair_gave_up") {
    return result.repairSignature
      ? `repair_gave_up:${result.repairSignature}`
      : "repair_gave_up";
  }
  if (includeBlocked && result.status === "blocked") {
    return "blocked";
  }
  return null;
}

export function createMemorySyncNoticeTracker(): MemorySyncNoticeTracker {
  const reportedByRepo = new Map<string, { failureState: string }>();

  return {
    evaluate(
      agentId: string,
      result: MemorySyncResult,
      options: MemorySyncNoticeOptions = {},
    ): MemorySyncNotice | null {
      const repoKey = getMemorySyncRepoKey(agentId, result);
      if (RECOVERY_STATUSES.has(result.status)) {
        reportedByRepo.delete(repoKey);
        return null;
      }

      const failureState = getFailureStateKey(
        result,
        options.includeBlocked === true,
      );
      if (!failureState) {
        return null;
      }

      if (reportedByRepo.get(repoKey)?.failureState === failureState) {
        return null;
      }

      const entry = { failureState };
      reportedByRepo.set(repoKey, entry);
      return {
        text: formatMemorySyncWarning(result),
        release() {
          if (reportedByRepo.get(repoKey) === entry)
            reportedByRepo.delete(repoKey);
        },
      };
    },
    clear(repoKey?: string): void {
      if (repoKey === undefined) {
        reportedByRepo.clear();
        return;
      }
      reportedByRepo.delete(repoKey);
    },
  };
}

const defaultNoticeTracker = createMemorySyncNoticeTracker();

export function resetPostTurnMemorySyncNotices(): void {
  defaultNoticeTracker.clear();
}

async function reportSyncResult(
  agentId: string,
  result: MemorySyncResult,
  options: {
    emitWarning?: RunPostTurnMemorySyncParams["emitWarning"];
    includeBlockedWarnings?: boolean;
    tracker: MemorySyncNoticeTracker;
  },
): Promise<void> {
  const line = redactGitAuthInText(formatPlainSyncLine(result));
  if (DEBUG_WARN_STATUSES.has(result.status)) {
    debugWarn("memfs-git", line);
  } else {
    debugLog("memfs-git", line);
  }

  if (!options.emitWarning) {
    if (RECOVERY_STATUSES.has(result.status)) {
      options.tracker.clear(getMemorySyncRepoKey(agentId, result));
    }
    return;
  }

  const warning = options.tracker.evaluate(agentId, result, {
    includeBlocked: options.includeBlockedWarnings,
  });
  if (!warning) return;
  try {
    const emitted = options.emitWarning(warning.text);
    if (emitted === false) {
      warning.release();
    } else if (typeof emitted === "object" && "delivered" in emitted) {
      void emitted.delivered.then((sent) => {
        if (!sent) warning.release();
      }, warning.release);
    } else {
      await emitted;
    }
  } catch (error) {
    warning.release();
    throw error;
  }
}

export async function syncAttachedRepositoriesAfterTurn(
  agentId: string,
  options: {
    conversationId?: string | null;
    actingUserId?: string | null;
    onBackgroundResult?: (result: MemorySyncResult) => void | Promise<void>;
    syncRepo?: (params: SyncMemoryRepoParams) => Promise<MemorySyncResult>;
    listRepositories?: (agentId: string) => Promise<AttachedAgentRepository[]>;
    getToken?: () => Promise<string>;
  } = {},
): Promise<MemorySyncResult[]> {
  const backend = getBackend();
  if (!backend.capabilities.remoteMemfs) {
    return [];
  }

  const listRepositories =
    options.listRepositories ?? listAttachedAgentRepositories;
  const attached = await listRepositories(resolveEffectiveAgentId(agentId));
  if (attached.length === 0) {
    return [];
  }

  const token = await (options.getToken ?? getAuthToken)();
  const syncRepo = options.syncRepo ?? syncMemoryRepo;
  const settled = await Promise.allSettled(
    attached.map((repository) =>
      syncRepo({
        agentId,
        conversationId: options.conversationId,
        actingUserId: options.actingUserId,
        onBackgroundResult: options.onBackgroundResult,
        repository: {
          name: repository.name,
          permissions: repository.permissions,
        },
        fetchFirst: false,
        token,
        backend,
      }),
    ),
  );

  return settled.map((entry, index) => {
    if (entry.status === "fulfilled") {
      return entry.value;
    }
    const repository = attached[index];
    return {
      status: "push_failed",
      summary:
        entry.reason instanceof Error
          ? entry.reason.message
          : String(entry.reason),
      repoDir: "",
      repositoryName: repository?.name,
      localOnly: false,
    };
  });
}

export async function runPostTurnMemorySyncBounded(
  params: RunPostTurnMemorySyncParams,
  dependencies: RunPostTurnMemorySyncDependencies = {},
  capMs = MEMORY_SYNC_WAIT_CAP_MS,
): Promise<void> {
  await awaitMemorySyncBounded(
    runPostTurnMemorySync(params, dependencies),
    params.debugLabel ?? "Post-turn memory sync",
    capMs,
  );
}

export async function runPostTurnMemorySync(
  params: RunPostTurnMemorySyncParams,
  dependencies: RunPostTurnMemorySyncDependencies = {},
): Promise<void> {
  if (isMemoryWorkerSession()) return;
  const debugLabel = params.debugLabel ?? "Post-turn memory sync";
  const syncRepo = dependencies.syncRepo ?? syncMemoryRepo;
  const tracker = params.noticeTracker ?? defaultNoticeTracker;
  const reportResult = (result: MemorySyncResult): Promise<void> =>
    reportSyncResult(params.agentId, result, {
      emitWarning: params.emitWarning,
      includeBlockedWarnings: params.includeBlockedWarnings,
      tracker,
    });
  const onBackgroundResult = async (
    result: MemorySyncResult,
  ): Promise<void> => {
    try {
      await reportResult(result);
    } catch (error) {
      debugWarn(
        "memfs-git",
        `${debugLabel} background warning failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };
  let memorySyncEnabled = true;

  try {
    if (params.isEnabled && !params.isEnabled(params.agentId)) {
      memorySyncEnabled = false;
    }
  } catch (error) {
    memorySyncEnabled = false;
    debugWarn(
      "memfs-git",
      `Skipping ${debugLabel} for MemFS because settings are unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (memorySyncEnabled) {
    try {
      const result = await syncRepo({
        agentId: params.agentId,
        conversationId: params.conversationId,
        actingUserId: params.actingUserId,
        fetchFirst: false,
        onMemoryPushed: params.onMemoryPushed,
        onBackgroundResult,
        recompile: dependencies.recompile,
      });
      if (result.status === "pushed") {
        params.onMemoryPushed?.();
      }
      if (result.remoteChangesLanded) {
        await recompileMemoryPromptIfSupported(
          params.conversationId ?? "default",
          params.agentId,
          dependencies.recompile,
          "memfs-git",
        );
      }
      await reportResult(result);
    } catch (error) {
      debugWarn(
        "memfs-git",
        `${debugLabel} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  try {
    const repositoryResults = await syncAttachedRepositoriesAfterTurn(
      params.agentId,
      {
        conversationId: params.conversationId,
        actingUserId: params.actingUserId,
        onBackgroundResult,
        syncRepo,
        listRepositories: dependencies.listRepositories,
        getToken: dependencies.getToken,
      },
    );
    for (const result of repositoryResults) {
      await reportResult(result);
    }
  } catch (error) {
    debugWarn(
      "memfs-git",
      `${debugLabel} shared-memory sync failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
