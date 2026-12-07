const REDACTED = "[REDACTED]";
const REDACTED_RAW = "[REDACTED_UNPARSEABLE_WS_PAYLOAD]";

const ALWAYS_SENSITIVE_KEYS = new Set([
  "access_token",
  "authorization_code",
  "client_secret",
  "credentials",
  "forwarded_skills",
  "handoff_key",
  "id_token",
  "mcp_originator_token",
  "raw",
  "refresh_token",
  "token",
]);
const OAUTH_CONTEXT_SENSITIVE_KEYS = new Set([
  "code",
  "error",
  "provider_response",
  "state",
]);

export function redactWsEventForLogging(event: unknown): unknown {
  if (typeof event === "string" && event.length > 4096) return REDACTED_RAW;
  const seen = {
    objects: new WeakSet<object>(),
    remaining: 1024,
    chars: 16384,
    depth: 0,
  };
  const oauthContext = isBrowserDeviceMcpOAuthValue(event);
  return typeof event === "string"
    ? redactString(event, seen, oauthContext)
    : redactValue(event, seen, oauthContext);
}

function redactValue(
  value: unknown,
  seen: {
    objects: WeakSet<object>;
    remaining: number;
    chars: number;
    depth: number;
  },
  oauthContext: boolean,
): unknown {
  if (--seen.remaining < 0 || seen.depth > 16) return "[TRUNCATED]";
  if (typeof value === "string") {
    if (value.length > 4096 || value.length > seen.chars) return "[TRUNCATED]";
    seen.chars -= value.length;
    return oauthContext ? redactString(value, seen, true) : value;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }
  if (seen.objects.has(value)) return "[CIRCULAR]";
  seen.objects.add(value);
  seen.depth++;
  try {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (const item of value) {
        if (seen.remaining <= 0) break;
        result.push(redactValue(item, seen, oauthContext));
      }
      return result;
    }
    const record = value as Record<string, unknown>;
    const nestedOAuthContext =
      oauthContext || isBrowserDeviceMcpOAuthValue(record);
    const result: Record<string, unknown> = Object.create(null);
    for (const key in record) {
      if (seen.remaining <= 0 || key.length > 256 || key.length > seen.chars)
        break;
      if (!Object.hasOwn(record, key)) continue;
      seen.chars -= key.length;
      seen.remaining--;
      const item = record[key];
      const normalizedKey = key.toLowerCase();
      const sensitive =
        ALWAYS_SENSITIVE_KEYS.has(normalizedKey) ||
        (nestedOAuthContext && OAUTH_CONTEXT_SENSITIVE_KEYS.has(normalizedKey));
      result[key] = sensitive
        ? normalizedKey === "raw"
          ? REDACTED_RAW
          : REDACTED
        : redactValue(item, seen, nestedOAuthContext);
    }
    return result;
  } finally {
    seen.objects.delete(value);
    seen.depth--;
  }
}

function redactString(
  value: string,
  seen: {
    objects: WeakSet<object>;
    remaining: number;
    chars: number;
    depth: number;
  },
  oauthContext: boolean,
): string | unknown {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return redactValue(
      parsed,
      seen,
      oauthContext || isBrowserDeviceMcpOAuthValue(parsed),
    );
  } catch {
    return REDACTED_RAW;
  }
}

function isBrowserDeviceMcpOAuthValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes('"type":"browser_device_mcp_oauth');
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const type = (value as { type?: unknown }).type;
  return (
    typeof type === "string" && type.startsWith("browser_device_mcp_oauth")
  );
}
