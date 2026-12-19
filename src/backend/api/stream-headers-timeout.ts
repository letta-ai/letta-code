const DEFAULT_STREAM_HEADERS_TIMEOUT_MS = 25_000;
const STREAM_HEADERS_TIMEOUT_ENV = "LETTA_STREAM_HEADERS_TIMEOUT_MS";

export function resolveStreamHeadersTimeoutMs(
  requestTimeoutMs: number | undefined,
): number | undefined {
  const rawOverride = process.env[STREAM_HEADERS_TIMEOUT_ENV];
  const override = rawOverride === undefined ? Number.NaN : Number(rawOverride);
  if (override === 0) return requestTimeoutMs;
  const headersTimeoutMs =
    Number.isFinite(override) && override > 0
      ? override
      : DEFAULT_STREAM_HEADERS_TIMEOUT_MS;
  if (requestTimeoutMs !== undefined && requestTimeoutMs > 0) {
    return Math.min(requestTimeoutMs, headersTimeoutMs);
  }
  return headersTimeoutMs;
}

export function withStreamHeadersTimeout<T extends { timeout?: number }>(
  options: T | undefined,
): T & { timeout?: number } {
  const timeout = resolveStreamHeadersTimeoutMs(options?.timeout);
  return { ...(options ?? ({} as T)), ...(timeout ? { timeout } : {}) };
}
