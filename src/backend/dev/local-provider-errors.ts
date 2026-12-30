import {
  type AssistantMessage,
  isContextOverflow,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import {
  getRetryDelayMs,
  isNonRetryableProviderErrorDetail,
  isQuotaLimitErrorDetail,
  parseRetryAfterHeaderMs,
  shouldRetryPreStreamTransientError,
} from "@/agent/turn-recovery-policy";
import { isRecord } from "@/utils/type-guards";
import { isContextWindowOverflowError } from "./context-window-overflow";

export class PiProviderError extends Error {
  readonly assistant: AssistantMessage;
  readonly statusCode?: number;

  constructor(assistant: AssistantMessage) {
    super(assistant.errorMessage ?? "Unknown local provider error");
    this.name = "PiProviderError";
    this.assistant = assistant;
    const status = assistant.diagnostics
      ?.map(
        (diagnostic) =>
          diagnostic.details?.statusCode ?? diagnostic.details?.status,
      )
      .find((value): value is number => typeof value === "number");
    this.statusCode = status;
  }
}

export interface LocalProviderErrorInfo {
  message: string;
  detail: string;
  error_type: "llm_error" | "local_backend_error";
  retryable: boolean;
  stop_reason: "llm_api_error" | "error";
}

const LOCAL_PROVIDER_MAX_RETRY_DELAY_MS = 60_000;
const RETRYABLE_LOCAL_PROVIDER_DETAIL_PATTERNS = [
  "server_error",
  "server error",
  "internal_error",
  "internal error",
  "service_unavailable",
  "service unavailable",
  "temporarily_unavailable",
  "temporarily unavailable",
  "you can retry your request",
  "retry your request",
  "websocket closed",
  "websocket error",
  "connection ended",
  "connection lost",
  "other side closed",
  "fetch failed",
  "upstream connect",
  "reset before headers",
  "socket hang up",
  "ended without",
  "http2 request did not get a response",
  "timed out",
  "terminated",
  "retry delay",
  "unable to verify",
  "websocket connection limit reached",
  "exceeded request buffer limit",
];

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function fallbackErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (isRecord(error) && typeof error.message === "string" && error.message) {
    return error.message;
  }
  if (isRecord(error) && isRecord(error.data)) {
    const dataMessage = error.data.message;
    if (typeof dataMessage === "string" && dataMessage) return dataMessage;
  }
  const text = String(error);
  if (text && text !== "[object Object]") return text;
  const serialized = stringifyValue(error);
  if (serialized && serialized !== "{}") return serialized;
  return "Unknown local provider error";
}

export function localProviderErrorDetail(error: unknown): string {
  const parts: string[] = [];
  const message = fallbackErrorMessage(error);
  if (message) parts.push(message);

  if (isRecord(error)) {
    for (const key of ["responseBody", "data", "body", "detail", "code"]) {
      const value = stringifyValue(error[key]);
      if (value) parts.push(value);
    }
    const cause = error.cause;
    if (isRecord(cause)) {
      const code = stringValue(cause.code);
      if (code) parts.push(code);
      const causeMessage = stringValue(cause.message);
      if (causeMessage) parts.push(causeMessage);
    } else if (cause instanceof Error) {
      parts.push(cause.message);
    }
  }

  return [...new Set(parts.filter(Boolean))].join("\n");
}

function* providerErrorRecords(
  detail: string,
): Generator<Record<string, unknown>> {
  const candidates = detail.includes("\n")
    ? [detail, ...detail.split("\n")]
    : [detail];
  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    if (start < 0) continue;
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start));
      if (isRecord(parsed)) yield parsed;
    } catch {}
  }
}

function isRetryableRateLimitJSONDetail(detail: string): boolean {
  for (const parsed of providerErrorRecords(detail)) {
    const type = stringValue(parsed.type)?.toLowerCase();
    const topLevelCode = stringValue(parsed.code)?.toLowerCase();
    const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
    const nestedType = stringValue(nestedError?.type)?.toLowerCase();
    const nestedCode = stringValue(nestedError?.code)?.toLowerCase();

    if (
      parsed.code === 429 ||
      nestedError?.code === 429 ||
      topLevelCode === "429" ||
      nestedCode === "429"
    )
      return true;
    if (type === "error" && nestedType === "too_many_requests") return true;
    if (
      typeof topLevelCode === "string" &&
      (topLevelCode.includes("exhausted") ||
        topLevelCode.includes("unavailable"))
    ) {
      return true;
    }
    if (typeof nestedCode === "string" && nestedCode.includes("rate_limit")) {
      return true;
    }
  }
  return false;
}

function hasRetryableLocalProviderDetail(detail: string): boolean {
  const normalized = detail.toLowerCase();
  return RETRYABLE_LOCAL_PROVIDER_DETAIL_PATTERNS.some((pattern) =>
    normalized.includes(pattern),
  );
}

function statusCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const status = error.statusCode ?? error.status;
  return typeof status === "number" ? status : undefined;
}

export function isLocalProviderOverflow(
  error: unknown,
  contextWindow?: number,
): boolean {
  if (error instanceof PiProviderError) {
    return isContextOverflow(error.assistant, contextWindow);
  }
  return isContextWindowOverflowError(error);
}

export function isRetryableLocalProviderError(error: unknown): boolean {
  if (isLocalProviderOverflow(error)) return false;

  const detail = localProviderErrorDetail(error);
  if (
    isQuotaLimitErrorDetail(detail) ||
    isNonRetryableProviderErrorDetail(detail)
  ) {
    return false;
  }
  if (error instanceof PiProviderError) {
    return isRetryableAssistantError(error.assistant);
  }
  if (isRecord(error) && error.isRetryable === true) return true;
  const status = statusCode(error);
  if (status !== undefined && status >= 500) return true;
  if (
    status === undefined &&
    (/^\s*(?:HTTP\s+)?429(?:[:\s]|$)/i.test(detail) ||
      isRetryableRateLimitJSONDetail(detail))
  ) {
    return true;
  }
  if (hasRetryableLocalProviderDetail(detail)) return true;
  return shouldRetryPreStreamTransientError({ status, detail });
}

function isLikelyProviderError(error: unknown, retryable: boolean): boolean {
  if (retryable || isLocalProviderOverflow(error)) return true;
  const detail = localProviderErrorDetail(error).toLowerCase();
  return (
    detail.includes("api") ||
    detail.includes("provider") ||
    detail.includes("rate limit") ||
    detail.includes("too many requests") ||
    detail.includes("overloaded") ||
    detail.includes("connection") ||
    detail.includes("socket") ||
    detail.includes("stream")
  );
}

export function normalizeLocalProviderError(
  error: unknown,
): LocalProviderErrorInfo {
  const retryable = isRetryableLocalProviderError(error);
  const detail = localProviderErrorDetail(error);
  const message = fallbackErrorMessage(error);
  const isProviderError = isLikelyProviderError(error, retryable);
  return {
    message,
    detail,
    error_type: isProviderError ? "llm_error" : "local_backend_error",
    retryable,
    stop_reason: retryable ? "llm_api_error" : "error",
  };
}

function metadataRetryAfterMs(detail: string): number | null {
  for (const parsed of providerErrorRecords(detail)) {
    const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
    const metadata = parsed.metadata ?? nestedError?.metadata;
    if (!isRecord(metadata) || !isRecord(metadata.headers)) continue;
    for (const [name, value] of Object.entries(metadata.headers)) {
      if (name.toLowerCase() !== "retry-after") continue;
      if (typeof value !== "string" && typeof value !== "number") continue;
      const delay = parseRetryAfterHeaderMs(String(value));
      if (delay !== null) return delay;
    }
  }
  return null;
}

export function localProviderRetryDelayMs(
  error: unknown,
  attempt: number,
): number {
  const detail = localProviderErrorDetail(error);
  const retryAfterMs =
    detail
      .split("\n")
      .map((line) => line.match(/retry-after(?:-ms)?:\s*([^\s]+)/i)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(parseRetryAfterHeaderMs)
      .find((value) => value !== null) ?? metadataRetryAfterMs(detail);
  return Math.min(
    getRetryDelayMs({
      category: "transient_provider",
      attempt,
      detail,
      retryAfterMs,
    }),
    LOCAL_PROVIDER_MAX_RETRY_DELAY_MS,
  );
}

export function localProviderRetryMessage(error: unknown): string {
  const status = statusCode(error);
  return `${status !== undefined ? `HTTP ${status}: ` : ""}${fallbackErrorMessage(error)}`;
}
