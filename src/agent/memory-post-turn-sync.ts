import {
  type AttachedAgentRepository,
  listAttachedAgentRepositories,
} from "@/agent/attached-repositories";
import { getAuthToken } from "@/agent/memory-auth";
import {
  type MemorySyncResult,
  type SyncMemoryRepoParams,
  syncMemoryRepo,
} from "@/agent/memory-sync";
import { recompileAgentSystemPrompt } from "@/agent/modify";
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
    timer.unref?.();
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

export interface RunPostTurnMemorySyncParams {
  agentId: string;
  conversationId?: string | null;
  actingUserId?: string | null;
  isEnabled?: (agentId: string) => boolean;
  emitWarning?: (text: string) => void | Promise<void>;
  onMemoryPushed?: () => void;
  debugLabel?: string;
}

export interface RunPostTurnMemorySyncDependencies {
  syncRepo?: (params: SyncMemoryRepoParams) => Promise<MemorySyncResult>;
  listRepositories?: (agentId: string) => Promise<AttachedAgentRepository[]>;
  getToken?: () => Promise<string>;
  recompile?: typeof recompileAgentSystemPrompt;
}

const WARNING_STATUSES = new Set<MemorySyncResult["status"]>([
  "push_failed",
  "blocked",
  "repair_gave_up",
]);

function formatPlainSyncLine(result: MemorySyncResult): string {
  const scope = result.repositoryName
    ? `shared memory "${result.repositoryName}"`
    : "memory";
  return `${scope} sync (${result.status}): ${result.summary}`;
}

async function reportSyncResult(
  result: MemorySyncResult,
  emitWarning?: (text: string) => void | Promise<void>,
): Promise<void> {
  const line = formatPlainSyncLine(result);
  if (WARNING_STATUSES.has(result.status)) {
    debugWarn("memfs-git", line);
    await emitWarning?.(line);
  } else {
    debugLog("memfs-git", line);
  }
}

async function recompileIfSupported(
  conversationId: string,
  agentId: string,
  recompile?: typeof recompileAgentSystemPrompt,
): Promise<void> {
  try {
    if (recompile || getBackend().capabilities.promptRecompile) {
      await (recompile ?? recompileAgentSystemPrompt)(conversationId, agentId);
    }
  } catch (error) {
    debugWarn(
      "memfs-git",
      `System prompt recompile failed after memory sync: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function syncAttachedRepositoriesAfterTurn(
  agentId: string,
  options: {
    conversationId?: string | null;
    actingUserId?: string | null;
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
        recompile: dependencies.recompile,
      });
      if (result.status === "pushed") {
        params.onMemoryPushed?.();
      }
      if (result.remoteChangesLanded) {
        await recompileIfSupported(
          params.conversationId ?? "default",
          params.agentId,
          dependencies.recompile,
        );
      }
      await reportSyncResult(result, params.emitWarning);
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
        syncRepo,
        listRepositories: dependencies.listRepositories,
        getToken: dependencies.getToken,
      },
    );
    for (const result of repositoryResults) {
      await reportSyncResult(result, params.emitWarning);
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
