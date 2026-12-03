import { appendFile, chmod, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { debugWarn } from "@/utils/debug";
import {
  acquireDurableFileLock,
  publishFile,
} from "@/utils/durable-lock-async";
import {
  type CronRunOutcome,
  type CronRunReason,
  type CronTask,
  getCronFilePath,
} from "./cron-task-data";

export type CronRunLogStatus = "ok" | "error" | "skipped";

export interface CronRunLogEntry {
  ts: number;
  jobId: string;
  action: "finished";
  status?: CronRunLogStatus;
  outcome?: CronRunOutcome;
  reason?: CronRunReason;
  error?: string;
  summary?: string;
  agentId?: string;
  conversationId?: string;
  runId?: string;
  runAtMs?: number;
  queueItemId?: string;
  scheduledFor?: string | null;
  firedAt?: string;
  missedCount?: number;
  windowStart?: string;
  windowEnd?: string;
}

export interface CronRunLogPage {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export const DEFAULT_CRON_RUN_LOG_MAX_BYTES = 2_000_000;
export const DEFAULT_CRON_RUN_LOG_KEEP_LINES = 2_000;

function assertSafeCronRunLogJobId(jobId: string): string {
  const trimmed = jobId.trim();
  if (!trimmed) {
    throw new Error("invalid cron run log job id");
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error("invalid cron run log job id");
  }
  return trimmed;
}

export function resolveCronRunLogPath(params: {
  storePath: string;
  jobId: string;
}): string {
  const storePath = path.resolve(params.storePath);
  const runsDir = path.resolve(path.dirname(storePath), "runs");
  const safeJobId = assertSafeCronRunLogJobId(params.jobId);
  const resolvedPath = path.resolve(runsDir, `${safeJobId}.jsonl`);
  if (!resolvedPath.startsWith(`${runsDir}${path.sep}`)) {
    throw new Error("invalid cron run log job id");
  }
  return resolvedPath;
}

export function getCronRunLogPath(jobId: string): string {
  return resolveCronRunLogPath({ storePath: getCronFilePath(), jobId });
}

async function pruneIfNeeded(
  filePath: string,
  opts: { maxBytes: number; keepLines: number },
): Promise<void> {
  const { size } = await stat(filePath);
  if (size <= opts.maxBytes) {
    return;
  }

  const raw = await readFile(filePath, "utf-8");
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const kept = lines.slice(Math.max(0, lines.length - opts.keepLines));
  await publishFile(filePath, `${kept.join("\n")}\n`);
}

const appends = new Map<string, Promise<void>>();

export async function appendCronRunLog(
  filePath: string,
  entry: CronRunLogEntry,
  opts?: { maxBytes?: number; keepLines?: number },
): Promise<void> {
  const resolved = path.resolve(filePath);
  const append = async () => {
    const release = await acquireDurableFileLock(resolved);
    try {
      await appendFile(resolved, `${JSON.stringify(entry)}\n`, {
        mode: 0o600,
        flush: true,
      });
      await chmod(resolved, 0o600).catch(() => {});
      await pruneIfNeeded(resolved, {
        maxBytes: opts?.maxBytes ?? DEFAULT_CRON_RUN_LOG_MAX_BYTES,
        keepLines: opts?.keepLines ?? DEFAULT_CRON_RUN_LOG_KEEP_LINES,
      });
    } finally {
      await release();
    }
  };
  const next = (appends.get(resolved) ?? Promise.resolve()).then(
    append,
    append,
  );
  appends.set(resolved, next);
  try {
    await next;
  } finally {
    if (appends.get(resolved) === next) appends.delete(resolved);
  }
}

function parseAllRunLogEntries(
  raw: string,
  jobId?: string,
  runId?: string,
): CronRunLogEntry[] {
  if (!raw.trim()) {
    return [];
  }
  const entries: CronRunLogEntry[] = [];
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    try {
      const obj = JSON.parse(line) as Partial<CronRunLogEntry> | null;
      if (!obj || typeof obj !== "object") {
        continue;
      }
      if (obj.action !== "finished") {
        continue;
      }
      if (typeof obj.jobId !== "string" || obj.jobId.trim().length === 0) {
        continue;
      }
      if (typeof obj.ts !== "number" || !Number.isFinite(obj.ts)) {
        continue;
      }
      if (jobId && obj.jobId !== jobId) {
        continue;
      }
      if (runId && obj.runId !== runId) {
        continue;
      }
      entries.push({
        ts: obj.ts,
        jobId: obj.jobId,
        action: "finished",
        status: obj.status,
        outcome: obj.outcome,
        reason: obj.reason,
        error: obj.error,
        summary: obj.summary,
        agentId: obj.agentId,
        conversationId: obj.conversationId,
        runId: obj.runId,
        runAtMs: obj.runAtMs,
        queueItemId: obj.queueItemId,
        scheduledFor: obj.scheduledFor,
        firedAt: obj.firedAt,
        missedCount: obj.missedCount,
        windowStart: obj.windowStart,
        windowEnd: obj.windowEnd,
      });
    } catch {}
  }
  return entries;
}

export async function readCronRunLogEntries(
  filePath: string,
  opts?: { limit?: number; jobId?: string; runId?: string },
): Promise<CronRunLogEntry[]> {
  const limit = Math.max(1, Math.min(5000, Math.floor(opts?.limit ?? 200)));
  let raw = "";
  try {
    await appends.get(path.resolve(filePath));
    raw = await readFile(path.resolve(filePath), "utf-8");
  } catch {
    return [];
  }
  return parseAllRunLogEntries(raw, opts?.jobId, opts?.runId).slice(-limit);
}

export async function readCronRunLogEntriesPage(
  filePath: string,
  opts?: { limit?: number; offset?: number; jobId?: string; runId?: string },
): Promise<CronRunLogPage> {
  const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const entries = (
    await readCronRunLogEntries(filePath, {
      limit: 5000,
      jobId: opts?.jobId,
      runId: opts?.runId,
    })
  ).toSorted((a, b) => b.ts - a.ts);
  const pageEntries = entries.slice(offset, offset + limit);
  const nextOffset = offset + pageEntries.length;
  return {
    entries: pageEntries,
    total: entries.length,
    offset,
    limit,
    hasMore: nextOffset < entries.length,
    nextOffset: nextOffset < entries.length ? nextOffset : null,
  };
}

export async function appendCronRunLogForTask(
  task: CronTask,
  entry: Omit<CronRunLogEntry, "action" | "agentId" | "jobId" | "ts"> & {
    ts?: number;
  },
): Promise<void> {
  await appendCronRunLog(getCronRunLogPath(task.id), {
    ts: entry.ts ?? Date.now(),
    jobId: task.id,
    action: "finished",
    agentId: task.agent_id,
    conversationId: task.conversation_id,
    ...entry,
  });
}

export async function safeAppendCronRunLogForTask(
  task: CronTask,
  entry: Parameters<typeof appendCronRunLogForTask>[1],
): Promise<void> {
  try {
    await appendCronRunLogForTask(task, entry);
  } catch (err) {
    debugWarn(
      "Cron",
      `Error writing run log for task ${task.id}:`,
      err instanceof Error ? err.message : err,
    );
  }
}
