const CLOUDFLARE_EDGE_5XX_MARKER_PATTERN =
  /(^|\s)(502|52[0-6])\s*<!doctype html|error code\s*(502|52[0-6])/i;
const CLOUDFLARE_EDGE_5XX_TITLE_PATTERN = /\|\s*(502|52[0-6])\s*:/i;
export function isCloudflareEdge52xHtmlError(text: string): boolean {
  const normalized = text.toLowerCase();
  const hasCloudflare = normalized.includes("cloudflare");
  const hasHtml =
    normalized.includes("<!doctype html") ||
    normalized.includes("<html") ||
    normalized.includes("error code");
  const has52xCode =
    CLOUDFLARE_EDGE_5XX_MARKER_PATTERN.test(text) ||
    CLOUDFLARE_EDGE_5XX_TITLE_PATTERN.test(text);

  return hasCloudflare && hasHtml && has52xCode;
}

const TRANSIENT_CODES =
  /^(500|502|504|52[0-4]|1001|1004|1015|1016|1033|1038|1200|1205)$/;
const TRANSIENT_CATEGORIES = new Set([
  "origin",
  "cloudflare",
  "dns",
  "rate_limit",
]);
const BLOCKING_CATEGORIES = new Set([
  "access_denied",
  "legal",
  "tls",
  "ssl",
  "unsupported",
]);

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function codeField(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return stringField(value);
}

function readCloudflareJson(value: unknown) {
  if (typeof value === "string") {
    const json = value.trimStart().replace(/^\d{3}\s+(?=\{)/, "");
    if (!json.startsWith("{")) return;
    try {
      value = JSON.parse(json);
    } catch {
      return;
    }
  }

  if (!value || typeof value !== "object") return;
  const body = value as Record<string, unknown>;
  if (body.cloudflare_error !== true) return;

  return {
    cloudflare_error: true,
    error_code: codeField(body.error_code),
    status: codeField(body.status),
    error_name: stringField(body.error_name),
    title: stringField(body.title),
    zone: stringField(body.zone),
    ray_id: stringField(body.ray_id),
    error_category: stringField(body.error_category),
    retryable: typeof body.retryable === "boolean" ? body.retryable : undefined,
  };
}

export function findCloudflareJsonError(error: unknown) {
  const outer =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : undefined;
  const body =
    outer?.error && typeof outer.error === "object"
      ? (outer.error as Record<string, unknown>)
      : undefined;
  return (
    readCloudflareJson(error) ??
    readCloudflareJson(outer?.error) ??
    readCloudflareJson(body?.error) ??
    readCloudflareJson(outer?.detail) ??
    readCloudflareJson(outer?.message) ??
    readCloudflareJson(body?.detail) ??
    readCloudflareJson(body?.message) ??
    readCloudflareJsonField(body?.error)
  );
}

function readCloudflareJsonField(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { detail, message } = value as Record<string, unknown>;
  return readCloudflareJson(detail) ?? readCloudflareJson(message);
}

export function isCloudflareJsonErrorRetryable(
  error: NonNullable<ReturnType<typeof findCloudflareJsonError>>,
): boolean {
  if (error.retryable === true) return true;
  const category = error.error_category ?? "";
  if (BLOCKING_CATEGORIES.has(category)) return false;
  return (
    TRANSIENT_CATEGORIES.has(category) ||
    TRANSIENT_CODES.test(error.error_code ?? error.status ?? "")
  );
}

export function isCloudflareRateLimitError(error: unknown): boolean {
  const json = findCloudflareJsonError(error);
  if (!json) return false;
  return (
    json.error_category === "rate_limit" ||
    /^(429|1015)$/.test(json.error_code ?? json.status ?? "")
  );
}

export function getCloudflareEdgeRetryability(
  error: unknown,
): boolean | undefined {
  const json = findCloudflareJsonError(error);
  if (json) return isCloudflareJsonErrorRetryable(json);
  if (
    typeof error === "string" &&
    (/\bCloudflare\s+(502|52[0-6])\b/i.test(error) ||
      isCloudflareEdge52xHtmlError(error))
  ) {
    return true;
  }
  return undefined;
}
