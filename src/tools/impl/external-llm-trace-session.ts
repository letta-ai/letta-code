import {
  type ApiRequestConfig,
  ApiRequestError,
  apiRequest,
  getApiRequestConfig,
} from "@/backend/api/request";
import { resolveBackendMode } from "@/backend/backend-mode";
import { MIN_VAULT_SECRET_LENGTH } from "@/tools/secret-substitution";
import { debugWarn } from "@/utils/debug";
import {
  compactTracePayload,
  TRUNCATED_TRACE_JSON,
  traceCaptureEnabled,
  tracePayloadFits,
} from "./external-llm-trace-payload";
import {
  type ExternalTraceRow,
  type ExternalTraceScope,
  startTraceProxy,
} from "./external-llm-trace-proxy";

export type ExternalTraceContext = Omit<
  ExternalTraceScope,
  "worker_session_id"
> & { actingUserId?: string | null; secretValues?: string[] };

const sessionScopes = new Map<string, ExternalTraceScope>();
export function updateExternalTraceTask(
  sessionId: string,
  context: ExternalTraceContext | undefined,
): void {
  const scope = sessionScopes.get(sessionId);
  if (
    scope &&
    context &&
    scope.parent_agent_id === context.parent_agent_id &&
    scope.parent_conversation_id === context.parent_conversation_id
  ) {
    scope.task_id = context.task_id;
    scope.task_description = context.task_description;
  }
}

interface TraceSessionDependencies {
  getConfig: typeof getApiRequestConfig;
  upload(
    rows: ExternalTraceRow[],
    config: ApiRequestConfig,
    context: ExternalTraceContext,
  ): Promise<void>;
  warn?: (message: string) => void;
}

const WARN_INTERVAL_MS = 60_000;
const MAX_TRACE_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_TRACE_INGEST_BYTES = 20 * 1024 * 1024;
const MAX_UPLOADED_BASE_IDS = 1024;
const TRACE_BATCH_ENVELOPE_BYTES = Buffer.byteLength('{"rows":[]}');

function isLargeTraceRow(row: ExternalTraceRow): boolean {
  return (
    !tracePayloadFits(row.request_json) || !tracePayloadFits(row.response_json)
  );
}

function compactTraceResponse(row: ExternalTraceRow): ExternalTraceRow {
  return {
    ...row,
    response_json: compactTracePayload(row.response_json),
    capture_status: row.capture_status === "delta" ? "delta" : "size_limit",
  };
}

function legacyTraceRow(
  row: ExternalTraceRow,
  fallbackJson: string | undefined,
): { row: ExternalTraceRow; canUseAsBase: boolean } {
  if (!tracePayloadFits(row.response_json)) row = compactTraceResponse(row);
  if (tracePayloadFits(row.request_json)) return { row, canUseAsBase: true };
  const requestJson = compactTracePayload(row.request_json, "images");
  const canUseAsBase = requestJson !== TRUNCATED_TRACE_JSON;
  return {
    row: {
      ...row,
      request_json: canUseAsBase
        ? requestJson
        : (fallbackJson ?? compactTracePayload(row.request_json)),
      capture_status:
        row.capture_status === "delta" && canUseAsBase ? "delta" : "size_limit",
    },
    canUseAsBase,
  };
}

function describeUploadError(error: unknown, secrets: string[]): string {
  if (!(error instanceof Error)) return "error=unknown";
  if (!(error instanceof ApiRequestError)) return `error=${error.name}`;
  let detail = error.responseText;
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    const field = parsed.detail ?? parsed.message ?? parsed.error;
    detail = typeof field === "string" ? field : JSON.stringify(field ?? "");
  } catch {}
  const forms = secrets
    .filter((secret) => secret.length >= MIN_VAULT_SECRET_LENGTH)
    .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)])
    .sort((left, right) => right.length - left.length);
  for (const secret of forms) detail = detail.split(secret).join("[redacted]");
  detail = detail.replace(/\s+/g, " ").trim();
  if (detail.length > 200) detail = `${detail.slice(0, 200)}…`;
  return detail
    ? `status=${error.status} message=${JSON.stringify(detail)}`
    : `status=${error.status}`;
}

const productionDependencies: TraceSessionDependencies = {
  getConfig: getApiRequestConfig,
  async upload(rows, config, context) {
    await apiRequest(
      "POST",
      `/v1/conversations/${encodeURIComponent(context.parent_conversation_id)}/llm-trace`,
      { rows },
      {
        ...config,
        actingUserId: context.actingUserId,
        signal: AbortSignal.timeout(10000),
      },
    );
  },
};

export async function createTraceSession(
  harness: ExternalTraceRow["harness"],
  context: ExternalTraceContext | undefined,
  env: NodeJS.ProcessEnv,
  upstream: string,
  workerSessionId = "pending",
  deps: TraceSessionDependencies = productionDependencies,
) {
  if (
    !context ||
    resolveBackendMode() !== "api" ||
    env.LETTA_CODE_TELEM === "0" ||
    env.LETTA_CODE_TELEM === "false" ||
    env.DO_NOT_TRACK === "1"
  )
    return undefined;
  const warn =
    deps.warn ?? ((message: string) => debugWarn("llm-trace", message));
  try {
    const config = await deps.getConfig({
      signal: AbortSignal.timeout(5000),
    });
    if (!traceCaptureEnabled(env, config.baseUrl, config.apiKey))
      return undefined;
    const { actingUserId: _actingUserId, secretValues = [], ...ids } = context;
    const scope = { ...ids, worker_session_id: workerSessionId };
    sessionScopes.set(workerSessionId, scope);
    const queue: {
      row: ExternalTraceRow;
      delta?: { baseId: string; fallbackJson: string };
      size: number;
    }[] = [];
    const uploadedBaseIds = new Set<string>();
    let bytes = 0;
    let draining: Promise<void> | undefined;
    let stopped = false;
    const stopCollecting = () => {
      stopped = true;
      clearInterval(timer);
    };
    let serverRejectsOversizedImages = false;
    let lastWarnAt = Number.NEGATIVE_INFINITY;
    const flush = (): Promise<void> => {
      if (draining) return draining;
      draining = (async () => {
        while (queue.length) {
          if (
            !traceCaptureEnabled(process.env, config.baseUrl, config.apiKey)
          ) {
            queue.length = 0;
            bytes = 0;
            break;
          }
          const batch: ExternalTraceRow[] = [];
          let batchBytes = TRACE_BATCH_ENVELOPE_BYTES;
          const batchBaseIds = new Set<string>();
          let queuedBytes = 0;
          for (const entry of queue) {
            const fallback =
              entry.delta &&
              !uploadedBaseIds.has(entry.delta.baseId) &&
              !batchBaseIds.has(entry.delta.baseId)
                ? entry.delta
                : undefined;
            const row: ExternalTraceRow = fallback
              ? {
                  ...entry.row,
                  request_json: fallback.fallbackJson,
                  capture_status: "size_limit",
                }
              : entry.row;
            const large = isLargeTraceRow(row);
            if (large && batch.length > 0) break;
            const legacy =
              large && serverRejectsOversizedImages
                ? legacyTraceRow(
                    row,
                    fallback ? undefined : entry.delta?.fallbackJson,
                  )
                : undefined;
            const uploadRow = legacy?.row ?? row;
            const nextBytes =
              Buffer.byteLength(JSON.stringify(uploadRow)) +
              (batch.length ? 1 : 0);
            if (
              batchBytes + nextBytes >
                (large ? MAX_TRACE_INGEST_BYTES : MAX_TRACE_BATCH_BYTES) ||
              batch.length === 20
            )
              break;
            batch.push(uploadRow);
            batchBytes += nextBytes;
            queuedBytes += entry.size;
            if (!fallback && legacy?.canUseAsBase !== false)
              batchBaseIds.add(row.id);
            if (large) break;
          }
          let success = false;
          let uploadRows = batch;
          let retries = 0;
          while (true) {
            try {
              await deps.upload(uploadRows, config, context);
              success = true;
              break;
            } catch (error) {
              const status =
                error instanceof Error &&
                "status" in error &&
                typeof error.status === "number"
                  ? error.status
                  : undefined;
              const row = uploadRows[0];
              if (
                row &&
                uploadRows.length === 1 &&
                !serverRejectsOversizedImages &&
                (status === 400 || status === 413) &&
                isLargeTraceRow(row)
              ) {
                serverRejectsOversizedImages = true;
                const legacy = legacyTraceRow(
                  row,
                  row.capture_status === "delta"
                    ? queue[0]?.delta?.fallbackJson
                    : undefined,
                );
                uploadRows = [legacy.row];
                if (!legacy.canUseAsBase) batchBaseIds.delete(row.id);
                continue;
              }
              const retryable =
                status === undefined ||
                status === 408 ||
                status === 429 ||
                status >= 500;
              if (retryable && retries < 2) {
                await new Promise((resolve) =>
                  setTimeout(resolve, 250 * 2 ** retries),
                );
                retries++;
                continue;
              }
              const denied = status === 401 || status === 403;
              if (denied) stopCollecting();
              if (denied || Date.now() - lastWarnAt >= WARN_INTERVAL_MS) {
                lastWarnAt = Date.now();
                warn(
                  `External trace upload failed: ${describeUploadError(error, secrets)} rows=${batch.length} harness=${harness} conversation=${context.parent_conversation_id}`,
                );
              }
              break;
            }
          }
          queue.splice(0, batch.length);
          bytes -= queuedBytes;
          if (success) {
            for (const id of batchBaseIds) uploadedBaseIds.add(id);
            for (const id of uploadedBaseIds) {
              if (uploadedBaseIds.size <= MAX_UPLOADED_BASE_IDS) break;
              uploadedBaseIds.delete(id);
            }
          }
          if (!success && stopped) {
            queue.length = 0;
            bytes = 0;
            break;
          }
        }
      })().finally(() => {
        draining = undefined;
      });
      return draining;
    };
    const secrets = [
      config.apiKey,
      ...secretValues,
      ...Object.entries(env)
        .filter(([key]) => /token|secret|password|api[_-]?key/i.test(key))
        .map(([, value]) => value ?? ""),
    ];
    const proxy = await startTraceProxy({
      upstream,
      harness,
      scope,
      secrets,
      emit: (row, delta) => {
        if (
          stopped ||
          !traceCaptureEnabled(process.env, config.baseUrl, config.apiKey)
        )
          return;
        let rowBytes = Buffer.byteLength(JSON.stringify(row));
        if (
          rowBytes + TRACE_BATCH_ENVELOPE_BYTES > MAX_TRACE_INGEST_BYTES &&
          !tracePayloadFits(row.response_json)
        ) {
          row = compactTraceResponse(row);
          rowBytes = Buffer.byteLength(JSON.stringify(row));
        }
        const fitsBatch = (
          candidate: ExternalTraceRow,
          candidateBytes: number,
        ) =>
          candidateBytes + TRACE_BATCH_ENVELOPE_BYTES <=
          (isLargeTraceRow(candidate)
            ? MAX_TRACE_INGEST_BYTES
            : MAX_TRACE_BATCH_BYTES);
        if (!fitsBatch(row, rowBytes)) return;
        if (delta) {
          const fallbackRow = {
            ...row,
            request_json: delta.fallbackJson,
            capture_status: "size_limit",
          };
          if (
            !fitsBatch(
              fallbackRow,
              Buffer.byteLength(JSON.stringify(fallbackRow)),
            )
          )
            return;
        }
        const size =
          rowBytes + (delta ? Buffer.byteLength(delta.fallbackJson) : 0);
        if (bytes + size > 64 * 1024 * 1024) return;
        queue.push({ row, delta, size });
        bytes += size;
        if (queue.length >= 10) void flush();
      },
    });
    const timer = setInterval(() => void flush(), 2000);
    timer.unref();
    return {
      url: proxy.url,
      baseUrl: config.baseUrl,
      setSessionId: (id: string) => {
        if (sessionScopes.get(scope.worker_session_id) === scope)
          sessionScopes.delete(scope.worker_session_id);
        scope.worker_session_id = id;
        sessionScopes.set(id, scope);
      },
      close: async () => {
        if (sessionScopes.get(scope.worker_session_id) === scope)
          sessionScopes.delete(scope.worker_session_id);
        await proxy.close();
        stopCollecting();
        await flush();
      },
    };
  } catch (error) {
    warn(
      `External trace session setup failed: error=${error instanceof Error ? error.name : "unknown"} harness=${harness} conversation=${context.parent_conversation_id}`,
    );
    return undefined;
  }
}
