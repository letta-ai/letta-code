import { statfsSync } from "node:fs";
import { totalmem } from "node:os";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { telemetry } from "./index";

export const EXTERNAL_WORKER_TURN_FAILED = "external_worker_turn_failed";
export const SANDBOX_DISK_FULL = "sandbox_disk_full";

const DISK_FULL_PATTERN = /\bENOSPC\b|no space left on device/i;
const DISK_FULL_USED_PERCENT = 95;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const lastReportedAt = new Map<string, number>();

export function shouldReportFailure(key: string, now = Date.now()): boolean {
  const last = lastReportedAt.get(key);
  if (last !== undefined && now - last < RATE_LIMIT_WINDOW_MS) return false;
  if (lastReportedAt.size > 1000) lastReportedAt.clear();
  lastReportedAt.set(key, now);
  return true;
}

export function resetFailureRateLimitForTest(): void {
  lastReportedAt.clear();
}

function safeId(id: string | null | undefined): string | undefined {
  return id && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined;
}

export interface MachineSize {
  memory_gb?: number;
  disk_total_gb?: number;
  disk_used_percent?: number;
}

export function readMachineSize(path = "/"): MachineSize {
  const size: MachineSize = { memory_gb: Math.round(totalmem() / 2 ** 30) };
  try {
    const stats = statfsSync(path);
    const total = stats.blocks * stats.bsize;
    if (total > 0) {
      size.disk_total_gb = Math.round(total / 2 ** 30);
      size.disk_used_percent = Math.round(
        ((stats.blocks - stats.bavail) / stats.blocks) * 100,
      );
    }
  } catch {}
  return size;
}

export type ExternalWorkerTurnFailureReason =
  | "disk_full"
  | "out_of_memory"
  | "broken_pipe"
  | "stdout_closed"
  | "exited"
  | "timeout"
  | "unknown";

export function classifyWorkerFailure(
  message: string,
): ExternalWorkerTurnFailureReason {
  if (DISK_FULL_PATTERN.test(message)) return "disk_full";
  if (/out of memory|\bOOM\b|oom-kill/i.test(message)) return "out_of_memory";
  if (/broken pipe|\bEPIPE\b/i.test(message)) return "broken_pipe";
  if (/stdout closed|lost stdout/i.test(message)) return "stdout_closed";
  if (/timed? ?out/i.test(message)) return "timeout";
  if (/exited|exit code|SIGKILL|SIGTERM/i.test(message)) return "exited";
  return "unknown";
}

const ERROR_SNIPPET_MAX_LENGTH = 160;

export function scrubErrorSnippet(message: string): string | undefined {
  const scrubbed = message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\b(Bearer|Basic|Digest)\s+\S+/gi, "$1 <redacted>")
    .replace(
      /\b(\w*(?:key|token|secret|password|auth)\w*)(["']?\s*[:=]\s*)(?:(["'])(?:\\[\s\S]|(?!\3)[^\\])*(?:\3|$)|(?!(?:Bearer|Basic|Digest)\b|<)[^\s"',;&]+)/gi,
      (_match: string, key: string, separator: string, quote?: string) =>
        `${key}${separator}${quote ? `${quote}<redacted>${quote}` : "<redacted>"}`,
    )
    .replace(/\b[a-zA-Z]:\\[^\s"'`]*/g, "<path>")
    .replace(/(^|[\s"'`(=:])(?:~|\.{1,2})?\/[^\s"'`)]*/g, "$1<path>")
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim();
  if (!scrubbed) return undefined;
  return scrubbed.length > ERROR_SNIPPET_MAX_LENGTH
    ? `${scrubbed.slice(0, ERROR_SNIPPET_MAX_LENGTH - 1)}…`
    : scrubbed;
}

function isAbortMessage(message: string): boolean {
  return (
    /\babort(ed)?\b|interrupted by user|cancelled/i.test(message) ||
    /^(?:stopped by parent|claude code process replaced by a new turn|codex turn interrupted)$/i.test(
      message,
    )
  );
}

export function reportExternalWorkerTurnFailure(options: {
  harness: string;
  error: string;
  errorCode?: string;
  agentId?: string;
  conversationId?: string;
  taskId?: string;
}): void {
  try {
    if (isAbortMessage(options.error)) return;
    const reason = classifyWorkerFailure(options.error);
    const conversationId = safeId(options.conversationId);
    const key = `${EXTERNAL_WORKER_TURN_FAILED}:${conversationId ?? "none"}:${reason}`;
    if (!shouldReportFailure(key)) return;
    telemetry.trackError(
      EXTERNAL_WORKER_TURN_FAILED,
      "External worker turn failed",
      JSON.stringify({
        reason,
        harness: /^[a-z-]{1,32}$/.test(options.harness)
          ? options.harness
          : undefined,
        error_code:
          options.errorCode && /^[a-zA-Z0-9_.:-]{1,64}$/.test(options.errorCode)
            ? options.errorCode
            : undefined,
        error_snippet: scrubErrorSnippet(options.error),
        worker_kind: workerKind(),
        agent_id: safeId(options.agentId),
        conversation_id: conversationId,
        task_id: safeId(options.taskId),
        ...readMachineSize(),
      }),
      { omitDebugLogTail: true },
    );
    void telemetry.flush().catch(() => {});
  } catch {}
}

function workerKind(): "agent" | "subagent" {
  return process.env.LETTA_PARENT_AGENT_ID ? "subagent" : "agent";
}

function diskSandboxContext() {
  const scope = process.env.LETTA_SANDBOX_SCOPE;
  return {
    sandbox_id: safeId(process.env.LETTA_SANDBOX_ID),
    sandbox_scope:
      scope === "shared" || scope === "agent" || scope === "conversation"
        ? scope
        : undefined,
  };
}

export function reportDiskCleanupIneffective(options: {
  usedFraction: number;
  agentId?: string | null;
  cwd?: string;
  readSize?: (path?: string) => MachineSize;
}): void {
  if (!isManagedCloudRuntime()) return;
  try {
    if (!shouldReportFailure(`${SANDBOX_DISK_FULL}:disk_cleanup`)) return;
    const size = (options.readSize ?? readMachineSize)(options.cwd);
    telemetry.trackError(
      SANDBOX_DISK_FULL,
      "Sandbox disk cleanup did not reclaim enough space",
      JSON.stringify({
        tool_name: "disk_cleanup",
        worker_kind: workerKind(),
        agent_id: safeId(options.agentId),
        ...diskSandboxContext(),
        ...size,
        disk_used_percent: Math.round(options.usedFraction * 100),
      }),
      { omitDebugLogTail: true },
    );
    void telemetry.flush().catch(() => {});
  } catch {}
}

export function reportFilesystemDiskFull(
  error: unknown,
  scope: { agentId: string | null; conversationId: string },
  operation: string,
  cwd?: string,
): void {
  if (
    typeof error !== "object" ||
    error === null ||
    !("code" in error) ||
    error.code !== "ENOSPC"
  ) {
    return;
  }
  reportDiskFullIfDetected({
    toolName: operation,
    errorCode: error.code,
    agentId: scope.agentId,
    conversationId: scope.conversationId,
    cwd,
  });
}

export function reportDiskFullIfDetected(options: {
  toolName: string;
  errorCode?: string;
  output?: string;
  agentId?: string | null;
  conversationId?: string | null;
  cwd?: string;
  readSize?: (path?: string) => MachineSize;
}): void {
  if (!isManagedCloudRuntime()) return;
  try {
    const coded = options.errorCode === "ENOSPC";
    if (!coded && !DISK_FULL_PATTERN.test(options.output ?? "")) return;
    const size = (options.readSize ?? readMachineSize)(options.cwd);
    if (!coded && (size.disk_used_percent ?? 0) < DISK_FULL_USED_PERCENT) {
      return;
    }
    const conversationId = safeId(options.conversationId);
    if (
      !shouldReportFailure(`${SANDBOX_DISK_FULL}:${conversationId ?? "none"}`)
    )
      return;
    telemetry.trackError(
      SANDBOX_DISK_FULL,
      "Sandbox disk full",
      JSON.stringify({
        reason: "disk_full",
        tool_name: /^[a-zA-Z0-9_.-]{1,64}$/.test(options.toolName)
          ? options.toolName
          : undefined,
        worker_kind: workerKind(),
        agent_id: safeId(options.agentId),
        conversation_id: conversationId,
        ...diskSandboxContext(),
        ...size,
      }),
      { omitDebugLogTail: true },
    );
    void telemetry.flush().catch(() => {});
  } catch {}
}
