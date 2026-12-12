const REDACTED = "[REDACTED]";
const PROVIDER_KEY =
  /(?:sk-(?:ant|proj|or-v1|let)-|nvapi-|gsk_|gh[pos]_|github_pat_|phx_|xox[baprs]-)[\w*-]+|AIza[\w-]{35}/g;
const SECRET_NAME =
  /(?:\w+[_-])?(?:api[_-]?key|(?:auth|access|refresh|id)[_-]?token|token|secret|password)/;
const SECRET_FIELD = new RegExp(
  `^(?:${SECRET_NAME.source}|authorization)$`,
  "i",
);

function assignmentPattern(name: RegExp): RegExp {
  return new RegExp(
    String.raw`\b(${name.source})(["']?\s*[:=]\s*)(?:(["'])(?:\\[\s\S]|(?!\3)[^\\])*(?:\3|$)|(?!(?:Bearer|Basic|Digest)\s+<redacted>)[^\s"',;&]+)`,
    "gi",
  );
}

const SECRET_ASSIGNMENT = assignmentPattern(SECRET_NAME);
const SNIPPET_ASSIGNMENT = assignmentPattern(
  /\w*(?:key|token|secret|password|auth)\w*/,
);

export function scrubCredentialAssignments(
  text: string,
  mode: "event" | "snippet",
): string {
  const snippet = mode === "snippet";
  const replacement = snippet ? "<redacted>" : REDACTED;
  return text.replace(
    snippet ? SNIPPET_ASSIGNMENT : SECRET_ASSIGNMENT,
    (_match: string, key: string, separator: string, quote = "") =>
      `${key}${separator}${quote}${replacement}${quote}`,
  );
}

export function scrubTelemetryString(text: string): string {
  return scrubCredentialAssignments(
    text
      .replace(/(:\/\/)[^\s/?#"']+@/g, `$1${REDACTED}@`)
      .replace(/\b(Bearer)\s+[^\s"',;&]+/gi, `$1 ${REDACTED}`)
      .replace(PROVIDER_KEY, REDACTED),
    "event",
  );
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return scrubTelemetryString(value);
  if (!value || typeof value !== "object") return value;
  if (depth >= 32) return REDACTED;
  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, depth + 1));
  }
  return scrubTelemetryData(value as Record<string, unknown>, depth + 1);
}

export function scrubTelemetryData(
  data: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      scrubTelemetryString(key),
      SECRET_FIELD.test(key) ? REDACTED : scrubValue(value, depth),
    ]),
  );
}
