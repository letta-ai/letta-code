import {
  type ApiRequestConfig,
  ApiRequestError,
  apiRequest,
  getApiRequestConfig,
} from "@/backend/api/request";
import { resolveBackendMode } from "@/backend/backend-mode";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { debugWarn } from "@/utils/debug";
import {
  getActiveListenerConnectionName,
  getSpawnerListenerInstanceId,
} from "@/websocket/listener/identity";
import {
  compactTracePayload,
  sanitizeTraceJson,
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
  "worker_session_id" | "worker_computer"
> & { actingUserId?: string | null; secretValues?: string[] };

export function describeWorkerComputer(
  env: NodeJS.ProcessEnv,
  connectionName: string | null | undefined,
  listenerId?: string | null,
): string {
  if (listenerId?.startsWith("sandbox:")) return listenerId;
  const sandboxId = env.DAYTONA_SANDBOX_ID?.trim();
  if (sandboxId) return `sandbox:${sandboxId}`;
  if (isManagedCloudRuntime(env)) return "cloud";
  const name = connectionName?.trim();
  return name ? `computer:${name}` : "local";
}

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
  for (const secret of secrets)
    if (secret.length >= 4) detail = detail.split(secret).join("[redacted]");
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
    const secrets = [
      config.apiKey,
      ...secretValues,
      ...Object.entries(env)
        .filter(([key]) => /token|secret|password|api[_-]?key/i.test(key))
        .map(([, value]) => value ?? ""),
    ];
    const computer = describeWorkerComputer(
      env,
      getActiveListenerConnectionName(),
      getSpawnerListenerInstanceId(),
    );
    const cleanComputer: string = JSON.parse(
      sanitizeTraceJson(JSON.stringify(computer), secrets),
    );
    const scope = {
      ...ids,
      worker_session_id: workerSessionId,
      worker_computer: cleanComputer.slice(0, 255).toWellFormed(),
    };
    sessionScopes.set(workerSessionId, scope);
    const queue: {
      row: ExternalTraceRow;
      delta?: { baseId: string; fallbackJson: string };
      size: number;
    }[] = [];
    let uploadedBaseId: string | undefined;
    let bytes = 0;
    let draining: Promise<void> | undefined;
    let closed = false;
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
          let baseId = uploadedBaseId;
          let queuedBytes = 0;
          for (const entry of queue) {
            const fallback =
              entry.delta?.baseId !== baseId ? entry.delta : undefined;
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
            baseId =
              fallback || legacy?.canUseAsBase === false ? undefined : row.id;
            if (large) break;
          }
          let success = false;
          let lastError: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await deps.upload(batch, config, context);
              success = true;
              break;
            } catch (error) {
              lastError = error;
              const row = batch[0];
              if (
                row &&
                batch.length === 1 &&
                error instanceof ApiRequestError &&
                (error.status === 400 || error.status === 413) &&
                isLargeTraceRow(row)
              ) {
                serverRejectsOversizedImages = true;
                const legacy = legacyTraceRow(
                  row,
                  row.capture_status === "delta"
                    ? queue[0]?.delta?.fallbackJson
                    : undefined,
                );
                try {
                  await deps.upload([legacy.row], config, context);
                  success = true;
                  if (!legacy.canUseAsBase) baseId = undefined;
                } catch (retryError) {
                  lastError = retryError;
                }
                break;
              }
              if (attempt < 2)
                await new Promise((resolve) =>
                  setTimeout(resolve, 250 * 2 ** attempt),
                );
            }
          }
          if (!success && Date.now() - lastWarnAt >= WARN_INTERVAL_MS) {
            lastWarnAt = Date.now();
            warn(
              `External trace upload failed: ${describeUploadError(lastError, secrets)} rows=${batch.length} harness=${harness} conversation=${context.parent_conversation_id}`,
            );
          }
          queue.splice(0, batch.length);
          bytes -= queuedBytes;
          if (success) uploadedBaseId = baseId;
          if (!success && closed) {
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
    const proxy = await startTraceProxy({
      upstream,
      harness,
      scope,
      secrets,
      emit: (row, delta) => {
        if (
          closed ||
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
        closed = true;
        clearInterval(timer);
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
