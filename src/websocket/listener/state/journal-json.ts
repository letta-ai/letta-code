const STRING_UNITS = 8192;
export const CHUNK_BYTES = 64 * 1024;

export function* stringParts(text: string): Generator<string> {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(offset + STRING_UNITS, text.length);
    if (
      end < text.length &&
      text.charCodeAt(end - 1) >= 0xd800 &&
      text.charCodeAt(end - 1) <= 0xdbff
    )
      end--;
    yield text.slice(offset, end);
    offset = end;
  }
}

function* quoted(text: string): Generator<string> {
  if (text.length <= STRING_UNITS) {
    yield JSON.stringify(text);
    return;
  }
  yield '"';
  for (const part of stringParts(text)) yield JSON.stringify(part).slice(1, -1);
  yield '"';
}

export function* jsonParts(value: unknown): Generator<string> {
  if (typeof value === "string") {
    yield* quoted(value);
  } else if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i) yield ",";
      yield* jsonParts(value[i]);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    let first = true;
    for (const [key, field] of Object.entries(value)) {
      if (field === undefined) continue;
      if (!first) yield ",";
      first = false;
      yield* quoted(key);
      yield ":";
      yield* jsonParts(field);
    }
    yield "}";
  } else yield JSON.stringify(value) ?? "null";
}

export function* encodeChunks(parts: Iterable<string>): Generator<Buffer> {
  let tokens: string[] = [],
    size = 0;
  for (const token of parts) {
    const length = Buffer.byteLength(token);
    if (size + length > CHUNK_BYTES) {
      yield Buffer.from(tokens.join(""));
      tokens = [];
      size = 0;
    }
    tokens.push(token);
    size += length;
  }
  if (size) yield Buffer.from(tokens.join(""));
}

export function copyInputJson<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyInputJson) as T;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, copyInputJson(v)]),
  ) as T;
}
