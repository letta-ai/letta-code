import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { MIN_VAULT_SECRET_LENGTH } from "@/tools/secret-substitution";
import {
  assembleTraceResponse,
  compactTracePayload,
  isAntigravityTitleRequest,
  MAX_TRACE_BUFFER_BYTES,
  sanitizeTraceJson,
  TRUNCATED_TRACE_JSON,
  tracePayloadFits,
} from "./external-llm-trace-payload";

export interface ExternalTraceScope {
  parent_agent_id: string;
  parent_conversation_id: string;
  task_id: string;
  task_description?: string;
  worker_session_id: string;
}
export interface ExternalTraceRow extends ExternalTraceScope {
  id: string;
  harness: "claude_code" | "codex" | "antigravity";
  model: string;
  request_json: string;
  response_json: string;
  request_size_bytes: number;
  response_size_bytes: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
  status: number;
  is_error: number;
  error_type: string;
  error_message: string;
  capture_status: string;
  created_at: string;
}

function withoutCacheBreakpoints(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const block = { ...item } as Record<string, unknown>;
  const cacheControl = block.cache_control;
  if (
    cacheControl &&
    typeof cacheControl === "object" &&
    "type" in cacheControl &&
    cacheControl.type === "ephemeral"
  )
    delete block.cache_control;
  if (Array.isArray(block.content))
    block.content = block.content.map(withoutCacheBreakpoints);
  return block;
}

export async function startTraceProxy(options: {
  upstream: string;
  harness: ExternalTraceRow["harness"];
  scope: ExternalTraceScope;
  secrets: string[];
  emit: (
    row: ExternalTraceRow,
    delta?: { baseId: string; fallbackJson: string },
  ) => void;
}) {
  const upstream = new URL(options.upstream);
  if (
    !["http:", "https:"].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password
  )
    throw new Error("Unsupported trace upstream");
  const prefix = `/${randomUUID()}`;
  const gemini = options.harness === "antigravity";
  const historyKey = gemini
    ? "contents"
    : options.harness === "claude_code"
      ? "messages"
      : "input";
  const comparable = (item: unknown) =>
    options.harness === "claude_code" ? withoutCacheBreakpoints(item) : item;
  let previous:
    | { id: string; sessionId: string; items: unknown[]; primary: boolean }
    | undefined;
  let activeCaptures = 0;
  const pending = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    if (!req.url?.startsWith(`${prefix}/`)) {
      res.writeHead(404).end();
      return;
    }
    const path =
      upstream.pathname.replace(/\/$/, "") + req.url.slice(prefix.length);
    const queryStart = path.indexOf("?");
    const pathname = queryStart < 0 ? path : path.slice(0, queryStart);
    const geminiCall = gemini
      ? /\/(?:models\/([^/?]+?)|v1internal):(?:streamG|g)enerateContent$/.exec(
          pathname,
        )
      : null;
    const capture =
      req.method === "POST" &&
      (gemini
        ? geminiCall !== null
        : /\/(messages|responses|compact)(\?|$)/.test(path));
    const captureBody = activeCaptures < 8;
    if (capture) activeCaptures++;
    const scope = { ...options.scope };
    const started = Date.now();
    const created = new Date().toISOString();
    let requestBytes = 0,
      responseBytes = 0;
    const requestChunks: Buffer[] = [],
      responseChunks: Buffer[] = [];
    let encoding = "";
    let status = 0,
      streaming = false,
      finished = false;
    const credentials = options.secrets.filter(
      (secret) => secret.length >= MIN_VAULT_SECRET_LENGTH,
    );
    if (geminiCall && queryStart >= 0) {
      const query = path.slice(queryStart + 1);
      for (const parameter of query.split("&")) {
        const key = new URLSearchParams(parameter).get("key");
        if (key) {
          credentials.push(
            key,
            encodeURIComponent(key),
            parameter.slice(parameter.indexOf("=") + 1),
          );
        }
      }
    }
    for (const name of [
      "authorization",
      "x-api-key",
      "x-goog-api-key",
      "cookie",
    ]) {
      const header = req.headers[name];
      if (typeof header === "string") {
        credentials.push(header);
        if (name === "authorization")
          credentials.push(header.replace(/^Bearer\s+/i, ""));
      }
    }
    credentials.sort((left, right) => right.length - left.length);
    const finish = (transportError = false) => {
      if (finished) return;
      finished = true;
      if (!capture) return;
      const work = new Promise<void>((resolve) =>
        setImmediate(() => {
          try {
            processCapture(transportError);
          } catch {
          } finally {
            activeCaptures--;
            resolve();
          }
        }),
      );
      pending.add(work);
      void work.finally(() => pending.delete(work));
    };
    const processCapture = (transportError: boolean) => {
      const id = randomUUID();
      const requestBuffered =
        captureBody && requestBytes <= MAX_TRACE_BUFFER_BYTES;
      const requestText = requestBuffered
        ? Buffer.concat(requestChunks).toString("utf8")
        : "";
      if (gemini && isAntigravityTitleRequest(requestText)) return;
      let responseBuffered =
        captureBody && responseBytes <= MAX_TRACE_BUFFER_BYTES;
      let responseRaw = Buffer.concat(responseChunks);
      try {
        const decoder =
          encoding === "gzip"
            ? gunzipSync
            : encoding === "deflate"
              ? inflateSync
              : encoding === "br"
                ? brotliDecompressSync
                : undefined;
        if (decoder && responseBuffered)
          responseRaw = decoder(responseRaw, {
            maxOutputLength: MAX_TRACE_BUFFER_BYTES,
          });
      } catch {
        responseBuffered = false;
      }
      const responseText = responseBuffered ? responseRaw.toString("utf8") : "";
      streaming ||= /(?:^|\r?\n)data:/.test(responseText);
      const assembled = assembleTraceResponse(responseText, streaming, gemini);
      let responseJson = responseBuffered
        ? sanitizeTraceJson(
            JSON.stringify(streaming ? assembled : assembled.response),
            credentials,
          )
        : TRUNCATED_TRACE_JSON;
      const responseTruncated =
        !responseBuffered || !tracePayloadFits(responseJson, true);
      if (responseBuffered && responseTruncated)
        responseJson = compactTracePayload(responseJson);

      let requestJson = requestBuffered
        ? sanitizeTraceJson(requestText, credentials)
        : TRUNCATED_TRACE_JSON;
      const parsed = JSON.parse(requestJson) as Record<string, unknown> | null;
      const inner = gemini ? parsed?.request : undefined;
      const request =
        inner && typeof inner === "object" && !Array.isArray(inner)
          ? (inner as Record<string, unknown>)
          : parsed;
      if (request !== parsed) requestJson = JSON.stringify(request);
      const items = request?.[historyKey];
      const primary =
        gemini &&
        (request?.systemInstruction !== undefined ||
          request?.tools !== undefined);
      const auxiliary =
        gemini &&
        !primary &&
        previous?.sessionId === scope.worker_session_id &&
        previous.primary;
      let requestTruncated = !requestBuffered || !tracePayloadFits(requestJson);
      let delta: { baseId: string; fallbackJson: string } | undefined;
      if (requestBuffered && requestTruncated) {
        if (
          !auxiliary &&
          previous?.sessionId === scope.worker_session_id &&
          Array.isArray(items)
        ) {
          const prefixItems = previous.items.length;
          if (
            prefixItems > 0 &&
            items.length > prefixItems &&
            previous.items.every((item, index) =>
              isDeepStrictEqual(item, comparable(items[index])),
            )
          ) {
            const rawDelta = JSON.stringify({
              ...request,
              [historyKey]: items.slice(prefixItems),
              base_trace_id: previous.id,
              prefix_items: prefixItems,
            });
            const deltaJson = tracePayloadFits(rawDelta, true)
              ? rawDelta
              : compactTracePayload(rawDelta, "images");
            if (deltaJson !== TRUNCATED_TRACE_JSON) {
              delta = {
                baseId: previous.id,
                fallbackJson: compactTracePayload(requestJson),
              };
              requestJson = deltaJson;
            }
          }
        }
        if (!delta) {
          requestTruncated = !tracePayloadFits(requestJson, true);
          if (requestTruncated) requestJson = compactTracePayload(requestJson);
        }
      }
      if (!auxiliary) {
        previous =
          Array.isArray(items) && (!requestTruncated || delta)
            ? {
                id,
                sessionId: scope.worker_session_id,
                items: items.map(comparable),
                primary,
              }
            : undefined;
      }
      const response = assembled.response;
      const usage = response.usage ?? {};
      const token = (value: unknown): number | null =>
        typeof value === "number" && Number.isFinite(value) && value >= 0
          ? Math.min(Math.trunc(value), 0xffffffff)
          : null;
      const metadata = gemini ? response.usageMetadata : undefined;
      const cached = token(
        metadata?.cachedContentTokenCount ??
          usage.cache_read_input_tokens ??
          usage.input_tokens_details?.cached_tokens,
      );
      const written = token(usage.cache_creation_input_tokens);
      let input = token(metadata?.promptTokenCount ?? usage.input_tokens);
      if (options.harness === "claude_code" && input !== null)
        input = token(input + (cached ?? 0) + (written ?? 0));
      const output = token(
        metadata?.candidatesTokenCount ?? usage.output_tokens,
      );
      const error =
        transportError ||
        status >= 400 ||
        Boolean(response.error) ||
        response.status === "failed";
      options.emit(
        {
          ...scope,
          task_description:
            scope.task_description === undefined
              ? undefined
              : JSON.parse(
                  sanitizeTraceJson(
                    JSON.stringify(scope.task_description),
                    credentials,
                  ),
                ),
          id,
          harness: options.harness,
          model: JSON.parse(
            sanitizeTraceJson(
              JSON.stringify(
                String(
                  gemini
                    ? (geminiCall?.[1] ??
                        parsed?.model ??
                        response.modelVersion ??
                        response.model ??
                        "")
                    : (response.model ?? request?.model ?? ""),
                ),
              ),
              credentials,
            ),
          ).slice(0, 255),
          request_json: requestJson,
          response_json: responseJson,
          request_size_bytes: Math.min(requestBytes, 0xffffffff),
          response_size_bytes: Math.min(responseBytes, 0xffffffff),
          prompt_tokens: input,
          completion_tokens: output,
          total_tokens: gemini
            ? token(metadata?.totalTokenCount)
            : input !== null && output !== null
              ? token(input + output)
              : null,
          cached_input_tokens: cached,
          cache_write_tokens: written,
          reasoning_tokens: token(
            metadata?.thoughtsTokenCount ??
              usage.output_tokens_details?.reasoning_tokens,
          ),
          cost_usd: null,
          latency_ms: Math.min(Date.now() - started, 0xffffffff),
          status,
          is_error: error ? 1 : 0,
          error_type: transportError
            ? "transport_error"
            : error
              ? "provider_error"
              : "",
          error_message: "",
          capture_status: delta
            ? "delta"
            : requestTruncated || responseTruncated
              ? "size_limit"
              : transportError || !assembled.complete
                ? "incomplete"
                : "complete",
          created_at: created,
        },
        delta,
      );
    };
    const headers = {
      ...req.headers,
      host: upstream.host,
    };
    const target = (
      upstream.protocol === "https:" ? httpsRequest : httpRequest
    )(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        path,
        method: req.method,
        headers,
      },
      (reply) => {
        status = reply.statusCode ?? 502;
        encoding = String(reply.headers["content-encoding"] ?? "");
        streaming = String(reply.headers["content-type"]).includes(
          "text/event-stream",
        );
        res.writeHead(status, reply.headers);
        reply.on("data", (chunk: Buffer) => {
          if (!capture) return;
          responseBytes += chunk.length;
          if (captureBody && responseBytes <= MAX_TRACE_BUFFER_BYTES)
            responseChunks.push(Buffer.from(chunk));
          else responseChunks.length = 0;
        });
        reply.on("end", () => finish());
        reply.on("error", () => {
          finish(true);
          res.socket?.destroy();
          res.destroy();
        });
        reply.pipe(res);
      },
    );
    target.on("error", () => {
      finish(true);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on("data", (chunk: Buffer) => {
      if (!capture) return;
      requestBytes += chunk.length;
      if (captureBody && requestBytes <= MAX_TRACE_BUFFER_BYTES)
        requestChunks.push(Buffer.from(chunk));
      else requestChunks.length = 0;
    });
    req.on("aborted", () => {
      finish(true);
      target.destroy();
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        finish(true);
        target.destroy();
      }
    });
    if (process.versions.bun === "1.3.14") {
      const contentLength = Number(req.headers["content-length"]);
      let completeBody: Buffer | undefined;
      const upload = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          if (chunk.length === contentLength) {
            completeBody = chunk;
            callback();
            return;
          }
          target.once("drain", () => queueMicrotask(callback));
          target.write(chunk);
        },
        final(callback) {
          target.end(completeBody, callback);
        },
      });
      const stopUpload = () => upload.destroy();
      target.once("error", stopUpload);
      target.once("close", stopUpload);
      req.pipe(upload);
    } else {
      req.pipe(target);
    }
  });
  if (options.harness === "codex") {
    server.on("upgrade", (_request, socket) => {
      socket.end(
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Trace proxy failed to listen");
  return {
    url: `http://127.0.0.1:${address.port}${prefix}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await Promise.all(pending);
    },
  };
}
