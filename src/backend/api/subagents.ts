import { randomUUID } from "node:crypto";
import type { SubagentRowStatus } from "@/agent/subagents/lifecycle";
import { resolveBackendMode } from "@/backend/backend-mode";
import { debugLog } from "@/utils/debug";
import { ApiRequestError, apiRequest } from "./request";
import { isCloudServerUrl } from "./server-url";

export type PersistedSubagentStatus = SubagentRowStatus;

export interface SubagentLinks {
  agent_id?: string | null;
  conversation_id?: string | null;
  worker_session_id?: string | null;
}

interface SubagentUpdate extends SubagentLinks {
  status?: PersistedSubagentStatus;
  archived?: boolean;
  report?: string;
  error_code?: string;
  error_message?: string;
  lease_ttl_seconds?: number;
  run_start?: true;
}

const MAX_RUN_REPORT_CHARS = 4_000;
const TERMINAL_PATCH_BACKOFF_MS = [250, 1_000];
const WORKER_LEASE_TTL_SECONDS = 300;
const WORKER_LEASE_RENEWAL_MS = 60_000;

export interface SubagentSpawn extends SubagentLinks {
  description: string;
  prompt: string;
  harness: string;
  launch_tool?: "dispatch";
  subagent_type: string | null;
  fork_context: boolean;
  model_config: Record<string, unknown> | null;
  computer: string | null;
  repositories: string[] | null;
  sandbox_size: string | null;
  mcp_config: Record<string, unknown> | null;
  parent_agent_id: string;
  parent_conversation_id: string;
  status: "starting";
}

interface SubagentRecord extends SubagentUpdate {
  status: PersistedSubagentStatus;
  run_id?: string | null;
  lease_expires_at?: string | null;
  subagent_id: string;
  description: string;
  harness: string;
  subagent_type: string | null;
  created_at: string;
  updated_at: string;
}

export function usesCloudSubagents(): boolean {
  return resolveBackendMode() === "api" && isCloudServerUrl();
}

export function listCloudSubagentsPage(
  conversationId: string,
  actingUserId: string | null | undefined,
  options: {
    archived?: boolean;
    after?: string;
    limit: number;
    status?: PersistedSubagentStatus;
  },
): Promise<SubagentRecord[]> {
  return apiRequest("GET", "/v1/subagents", undefined, {
    actingUserId,
    signal: AbortSignal.timeout(15_000),
    query: {
      parent_conversation_id: conversationId,
      archived: options.archived ?? false,
      after: options.after,
      limit: options.limit,
      status: options.status,
    },
  });
}

async function listCloudSubagents(
  conversationId: string,
  actingUserId?: string | null,
  archived = false,
): Promise<SubagentRecord[]> {
  const records: SubagentRecord[] = [];
  let after: string | undefined;
  while (true) {
    const page = await listCloudSubagentsPage(conversationId, actingUserId, {
      archived,
      after,
      limit: 200,
    });
    records.push(...page);
    if (page.length < 200) return records;
    after = page.at(-1)?.subagent_id;
  }
}

function isTransientUpdateError(error: unknown): boolean {
  if (error instanceof ApiRequestError)
    return error.status === 408 || error.status === 429 || error.status >= 500;
  return (
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

function isTerminalStatus(status?: PersistedSubagentStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "stopped" ||
    status === "timed_out"
  );
}

export function queueSubagentUpdates(
  record: Promise<string | undefined>,
  update: (id: string, change: SubagentUpdate) => Promise<unknown>,
): (change: SubagentUpdate) => unknown {
  let pending = record.catch(() => {
    debugLog("subagents", "Could not resolve the persisted subagent");
    return undefined;
  });
  return (change) => {
    pending = pending.then(async (id) => {
      if (id) {
        const terminal = isTerminalStatus(change.status);
        for (let attempt = 0; ; attempt++) {
          try {
            await update(id, change);
            break;
          } catch (error) {
            const backoff = TERMINAL_PATCH_BACKOFF_MS[attempt];
            if (
              !terminal ||
              backoff === undefined ||
              !isTransientUpdateError(error)
            ) {
              debugLog(
                "subagents",
                `Could not update the persisted subagent (${change.status ?? "links"})`,
              );
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, backoff));
          }
        }
      }
      return id;
    });
    return pending;
  };
}

export function createSubagentWriter(
  input: SubagentSpawn,
  actingUserId?: string | null,
  renewLease = false,
): (change: SubagentUpdate) => unknown {
  const record = apiRequest<SubagentRecord>(
    "POST",
    "/v1/subagents",
    { ...input },
    {
      actingUserId,
      signal: AbortSignal.timeout(15_000),
    },
  );
  const write = subagentRunWriter(record, actingUserId, false, renewLease);
  write({ status: input.status });
  return write;
}

function subagentRunWriter(
  record: Promise<SubagentRecord | undefined>,
  actingUserId: string | null | undefined,
  reopen: boolean,
  renewLease: boolean,
): (change: SubagentUpdate) => unknown {
  const runId = randomUUID();
  let timer: ReturnType<typeof setInterval> | undefined;
  let leaseEnabled = renewLease;
  let terminal = false;
  const update = queueSubagentUpdates(
    record.then((row) => row?.subagent_id),
    async (id, { report, error_message, lease_ttl_seconds, ...change }) => {
      const previousRunId = change.run_start
        ? (await record)?.run_id
        : undefined;
      const write = (ttl?: number) =>
        apiRequest<SubagentRecord>(
          "PATCH",
          `/v1/subagents/${encodeURIComponent(id)}`,
          {
            ...change,
            run_id: runId,
            ...(change.run_start && { expected_run_id: previousRunId ?? null }),
            ...(report
              ? { report: report.slice(0, MAX_RUN_REPORT_CHARS) }
              : {}),
            ...(error_message !== undefined && {
              error_message: error_message.slice(0, MAX_RUN_REPORT_CHARS),
            }),
            ...(ttl !== undefined && { lease_ttl_seconds: ttl }),
          },
          { actingUserId, signal: AbortSignal.timeout(15_000) },
        );
      if (lease_ttl_seconds !== undefined && !leaseEnabled && !change.run_start)
        return;
      const ttl = leaseEnabled ? lease_ttl_seconds : undefined;
      try {
        const row = await write(ttl);
        if (ttl !== undefined && !terminal && !timer && row?.lease_expires_at) {
          timer = setInterval(
            () => update({ lease_ttl_seconds: WORKER_LEASE_TTL_SECONDS }),
            WORKER_LEASE_RENEWAL_MS,
          );
          timer.unref();
        }
      } catch (error) {
        if (error instanceof ApiRequestError) {
          if (
            ttl !== undefined &&
            (error.status === 400 || error.status === 422)
          ) {
            leaseEnabled = false;
            clearInterval(timer);
            if (change.run_start) await write();
            return;
          }
          if (
            error.status === 404 ||
            error.status === 409 ||
            error.status === 412
          ) {
            leaseEnabled = false;
            clearInterval(timer);
          }
        }
        throw error;
      }
    },
  );
  let first = true;
  return (change) => {
    if (isTerminalStatus(change.status)) {
      terminal = true;
      clearInterval(timer);
    }
    const writing = update(
      first
        ? {
            ...change,
            run_start: true,
            ...(reopen && { archived: false }),
            ...(leaseEnabled &&
              !terminal && { lease_ttl_seconds: WORKER_LEASE_TTL_SECONDS }),
          }
        : change,
    );
    first = false;
    return writing;
  };
}

export function resumeSubagentWriter(
  conversationId: string,
  target: Pick<SubagentLinks, "conversation_id" | "worker_session_id">,
  actingUserId?: string | null,
  renewLease = false,
) {
  if (
    !usesCloudSubagents() ||
    conversationId === "default" ||
    (!target.conversation_id && !target.worker_session_id)
  )
    return undefined;
  const matches = (record: SubagentRecord) =>
    target.worker_session_id
      ? record.worker_session_id === target.worker_session_id
      : record.conversation_id === target.conversation_id;
  const record = (async () => {
    for (const archived of [false, true]) {
      const records = await listCloudSubagents(
        conversationId,
        actingUserId,
        archived,
      );
      const match = records
        .filter(matches)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
      if (match) return match;
    }
    return undefined;
  })();
  const update = subagentRunWriter(record, actingUserId, true, renewLease);
  return { update, found: record.then(Boolean, () => false) };
}
