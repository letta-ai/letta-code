import {
  type ApiRequestConfig,
  apiRequest,
  getApiRequestConfig,
} from "@/backend/api/request";
import { resolveBackendMode } from "@/backend/backend-mode";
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

const taskUpdates = new Map<
  string,
  (context: ExternalTraceContext | undefined) => void
>();
export function updateExternalTraceTask(
  sessionId: string,
  context: ExternalTraceContext | undefined,
): void {
  taskUpdates.get(sessionId)?.(context);
}

function actingUser(context: ExternalTraceContext) {
  const user =
    context.actingUserId === undefined
      ? process.env.LETTA_ACTING_USER_ID
      : context.actingUserId;
  return user?.trim() || null;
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
    const owner = { ...ids, actingUserId: actingUser(context) };
    const allowed = () =>
      resolveBackendMode() === "api" &&
      traceCaptureEnabled(env, config.baseUrl, config.apiKey) &&
      traceCaptureEnabled(process.env, config.baseUrl, config.apiKey);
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
          if (!allowed()) {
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
              const current = await deps.getConfig({
                signal: AbortSignal.timeout(5000),
              });
              if (
                !allowed() ||
                current.baseUrl !== config.baseUrl ||
                current.apiKey !== config.apiKey
              ) {
                stopCollecting();
                break;
              }
              await deps.upload(uploadRows, config, owner);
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
                  `External trace upload failed: status=${status ?? "unknown"} retries=${retries} rows=${batch.length} harness=${harness} conversation=${context.parent_conversation_id}`,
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
    let scopeValid = true;
    const updateTask = (next: ExternalTraceContext | undefined) => {
      if (
        !next ||
        next.parent_agent_id !== scope.parent_agent_id ||
        next.parent_conversation_id !== scope.parent_conversation_id ||
        actingUser(next) !== owner.actingUserId ||
        !allowed()
      ) {
        scopeValid = false;
        return;
      }
      scope.task_id = next.task_id;
      scope.task_description = next.task_description;
      for (const secret of next.secretValues ?? []) {
        if (!secrets.includes(secret)) secrets.push(secret);
      }
    };
    let dropped = 0;
    const drop = (cause: string) => {
      dropped++;
      if (Date.now() - lastWarnAt >= WARN_INTERVAL_MS) {
        lastWarnAt = Date.now();
        warn(
          `External trace dropped: cause=${cause} total=${dropped} harness=${harness}`,
        );
      }
    };
    const proxy = await startTraceProxy({
      upstream,
      harness,
      scope,
      secrets,
      canCapture: () => scopeValid && !stopped && allowed(),
      emit: (row, delta) => {
        if (stopped || !allowed()) return;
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
        if (!fitsBatch(row, rowBytes)) return drop("row_size");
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
            return drop("fallback_size");
        }
        const size =
          rowBytes + (delta ? Buffer.byteLength(delta.fallbackJson) : 0);
        if (bytes + size > 64 * 1024 * 1024) return drop("queue_full");
        queue.push({ row, delta, size });
        bytes += size;
        if (queue.length >= 10) void flush();
      },
    });
    taskUpdates.set(workerSessionId, updateTask);
    const timer = setInterval(() => void flush(), 2000);
    timer.unref();
    return {
      url: proxy.url,
      baseUrl: config.baseUrl,
      setSessionId: (id: string) => {
        if (taskUpdates.get(scope.worker_session_id) === updateTask)
          taskUpdates.delete(scope.worker_session_id);
        scope.worker_session_id = id;
        taskUpdates.set(id, updateTask);
      },
      close: async () => {
        if (taskUpdates.get(scope.worker_session_id) === updateTask)
          taskUpdates.delete(scope.worker_session_id);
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
