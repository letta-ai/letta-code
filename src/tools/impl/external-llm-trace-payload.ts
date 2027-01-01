import { LETTA_CLOUD_API_URL } from "@/backend/api/cloud-url";

export const MAX_TRACE_PAYLOAD_BYTES = 2 * 1024 * 1024;
const SENSITIVE =
  /^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api[_-]?key|cookies?|set-cookie|x-auth-token|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)$/i;
type JsonObject = Record<string, any>;

export function traceCaptureEnabled(
  env: NodeJS.ProcessEnv,
  baseUrl: string,
  apiKey: string,
): boolean {
  const url = URL.parse(baseUrl);
  return (
    env.LETTA_CODE_TELEM !== "0" &&
    env.LETTA_CODE_TELEM !== "false" &&
    env.DO_NOT_TRACK !== "1" &&
    url?.protocol === "https:" &&
    url.origin === LETTA_CLOUD_API_URL &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    Boolean(apiKey)
  );
}

export function sanitizeTraceJson(raw: string, secrets: string[]): string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return JSON.stringify({ omitted: "invalid_json" });
  }
  const forms = [
    ...new Set(
      secrets
        .filter(Boolean)
        .flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]),
    ),
  ].sort((a, b) => b.length - a.length);
  const redact = (text: string) => {
    for (const secret of forms) text = text.replaceAll(secret, "[REDACTED]");
    return text;
  };
  return JSON.stringify(value, (key, candidate: unknown) => {
    if (SENSITIVE.test(key)) return "[REDACTED]";
    if (key === "partialArgs" || key === "partial_args") return undefined;
    if (typeof candidate === "string") return redact(candidate);
    if (
      (key === "parts" || key === "content" || key === "summary") &&
      Array.isArray(candidate) &&
      candidate.length > 1
    ) {
      const blocks = candidate.filter((part) => typeof part?.text === "string");
      if (blocks.length > 1) {
        const joined = blocks.map((block) => redact(block.text)).join("");
        if (forms.some((secret) => joined.includes(secret))) {
          for (const block of blocks) block.text = "[REDACTED]";
        }
      }
    }
    return candidate;
  });
}

export function isAntigravityTitleRequest(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    const instruction =
      parsed?.request?.systemInstruction ?? parsed?.systemInstruction;
    return (
      Array.isArray(instruction?.parts) &&
      instruction.parts.some(
        (part: JsonObject | null) =>
          typeof part?.text === "string" &&
          part.text.startsWith(
            "You are a conversation title generator. The message provided is a transcript of a USER's request",
          ),
      )
    );
  } catch {
    return false;
  }
}

function isPlainGeminiText(part: JsonObject | null | undefined): boolean {
  return (
    typeof part?.text === "string" &&
    Object.keys(part).every((key) => key === "text" || key === "thought")
  );
}

function assembleGeminiEvent(
  response: JsonObject,
  event: JsonObject,
  candidates: Map<number, JsonObject>,
): void {
  const { candidates: updates, usageMetadata, ...metadata } = event;
  Object.assign(response, metadata);
  if (usageMetadata)
    response.usageMetadata = { ...response.usageMetadata, ...usageMetadata };
  if (!Array.isArray(updates)) return;
  for (const [position, update] of updates.entries()) {
    if (!update || typeof update !== "object") continue;
    const index = Number.isInteger(update.index) ? update.index : position;
    const { content, ...fields } = update;
    const candidate = candidates.get(index) ?? {};
    Object.assign(candidate, fields);
    if (content && typeof content === "object") {
      const { parts, ...contentFields } = content;
      candidate.content ??= { parts: [] };
      Object.assign(candidate.content, contentFields);
      if (Array.isArray(parts)) {
        const assembledParts = candidate.content.parts;
        for (const part of parts) {
          const previous = assembledParts.at(-1);
          if (
            isPlainGeminiText(previous) &&
            isPlainGeminiText(part) &&
            Boolean(previous.thought) === Boolean(part.thought)
          ) {
            assembledParts[assembledParts.length - 1] = {
              ...previous,
              text: previous.text + part.text,
            };
          } else {
            assembledParts.push(part);
          }
        }
      }
    }
    candidates.set(index, candidate);
  }
}

function geminiResponse(event: JsonObject): JsonObject {
  const inner = event.response;
  return inner && typeof inner === "object" && !Array.isArray(inner)
    ? inner
    : event;
}

function assembleResponse(
  raw: string,
  streaming: boolean,
  gemini: boolean,
): { response: JsonObject; complete: boolean } {
  if (!streaming) {
    try {
      const response = JSON.parse(raw);
      if (!response || typeof response !== "object" || Array.isArray(response))
        return { response: {}, complete: false };
      return {
        response: gemini ? geminiResponse(response) : response,
        complete: true,
      };
    } catch {
      return { response: {}, complete: false };
    }
  }
  let eventCount = 0;
  let malformed = false;
  let response: JsonObject = {};
  let complete = false;
  const inputs = new Map<number, string>();
  const candidates = new Map<number, JsonObject>();
  for (const frame of raw.replace(/\r\n/g, "\n").split("\n\n")) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    let event: JsonObject;
    try {
      event = JSON.parse(data);
    } catch {
      malformed = true;
      continue;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      malformed = true;
      continue;
    }
    if (gemini) event = geminiResponse(event);
    eventCount++;
    if (gemini) {
      assembleGeminiEvent(response, event, candidates);
      continue;
    }
    if (
      event.type === "response.completed" ||
      event.type === "response.failed" ||
      event.type === "response.incomplete"
    ) {
      response = event.response ?? {};
      complete = Boolean(event.response);
    }
    if (event.type === "message_start") {
      if (!event.message || typeof event.message !== "object") {
        malformed = true;
        continue;
      }
      response = event.message;
    }
    if (
      String(event.type).startsWith("content_block_") &&
      (!Number.isInteger(event.index) ||
        event.index < 0 ||
        event.index > eventCount)
    )
      throw new Error("Invalid content block index");
    if (event.type === "content_block_start") {
      response.content ??= [];
      response.content[event.index] = event.content_block;
    }
    if (event.type === "content_block_delta") {
      const block = response.content?.[event.index];
      const delta = event.delta;
      if (!block || !delta) {
        malformed = true;
        continue;
      }
      if (delta.type === "text_delta")
        block.text = (block.text ?? "") + delta.text;
      if (delta.type === "thinking_delta")
        block.thinking = (block.thinking ?? "") + delta.thinking;
      if (delta.type === "signature_delta")
        block.signature = (block.signature ?? "") + delta.signature;
      if (delta.type === "input_json_delta")
        inputs.set(
          event.index,
          (inputs.get(event.index) ?? "") + delta.partial_json,
        );
    }
    if (event.type === "message_delta") {
      Object.assign(response, event.delta);
      response.usage = { ...response.usage, ...event.usage };
    }
    if (event.type === "message_stop") complete = true;
    if (event.type === "error") {
      response.error = event.error;
      complete = true;
    }
  }
  if (gemini) {
    if (candidates.size) {
      response.candidates = [...candidates.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, candidate]) => candidate);
    }
    complete =
      Boolean(response.error || response.promptFeedback?.blockReason) ||
      (candidates.size > 0 &&
        [...candidates.values()].every((candidate) =>
          Boolean(candidate.finishReason),
        ));
  }
  for (const [index, input] of inputs) {
    try {
      response.content[index].input = JSON.parse(input);
    } catch {
      complete = false;
    }
  }
  return { response, complete: complete && !malformed };
}

export function assembleTraceResponse(
  raw: string,
  streaming: boolean,
  gemini = false,
): ReturnType<typeof assembleResponse> {
  try {
    return assembleResponse(raw, streaming, gemini);
  } catch {
    return {
      response: { omitted: "malformed_response" },
      complete: false,
    };
  }
}

export const MAX_TRACE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_ENCODED_PAYLOAD_BYTES = 3 * 1024 * 1024;
const MAX_ENCODED_IMAGE_PAYLOAD_BYTES = 14 * 1024 * 1024;
const truncated = { truncated: "size_limit" };
export const TRUNCATED_TRACE_JSON = JSON.stringify(truncated);

function traceJsonFits(bytes: number, encodedBytes: number): boolean {
  return (
    bytes <= MAX_TRACE_PAYLOAD_BYTES &&
    encodedBytes <= MAX_ENCODED_PAYLOAD_BYTES
  );
}

export function tracePayloadFits(
  json: string,
  allowLargeImages = false,
): boolean {
  const bytes = Buffer.byteLength(json);
  const limit = allowLargeImages
    ? MAX_ENCODED_IMAGE_PAYLOAD_BYTES
    : MAX_TRACE_PAYLOAD_BYTES;
  if (bytes > limit) return false;
  const encodedBytes = Buffer.byteLength(JSON.stringify(json));
  if (traceJsonFits(bytes, encodedBytes)) return true;
  if (!allowLargeImages || encodedBytes > limit) return false;
  let hasImage = false;
  const withoutImages = JSON.stringify(JSON.parse(json), (_key, value) => {
    if (value && typeof value === "object" && isInlineImage(value)) {
      hasImage = true;
      return truncated;
    }
    return value;
  });
  return hasImage && tracePayloadFits(withoutImages);
}

function isInlineImage(value: JsonObject): boolean {
  if (value.type === "image")
    return (
      value.source?.type === "base64" && typeof value.source.data === "string"
    );
  const url =
    typeof value.image_url === "string"
      ? value.image_url
      : value.image_url?.url;
  return (
    (value.type === "input_image" || value.type === "image_url") &&
    typeof url === "string" &&
    /^data:image\/[^;,]+;base64,/i.test(url)
  );
}

export function compactTracePayload(
  json: string,
  mode: "full" | "images" = "full",
): string {
  const payload: unknown = JSON.parse(json);
  if (!payload || typeof payload !== "object") return TRUNCATED_TRACE_JSON;
  if (mode === "full" && !Array.isArray(payload)) {
    const object = payload as Record<string, unknown>;
    delete object.system;
    delete object.tools;
    delete object.truncated;
  }
  const marked = () =>
    JSON.stringify(
      Array.isArray(payload)
        ? { items: payload, ...truncated }
        : { ...payload, ...truncated },
    );
  const initial = marked();
  let bytes = Buffer.byteLength(initial);
  let encodedBytes = Buffer.byteLength(JSON.stringify(initial));
  if (traceJsonFits(bytes, encodedBytes)) return initial;

  function shrink(imagesOnly: boolean) {
    const candidates: {
      bytes: number;
      encodedBytes: number;
      replace: () => void;
    }[] = [];
    function collect(container: Record<string, unknown> | unknown[]) {
      for (const [key, value] of Object.entries(container)) {
        const isObject = value !== null && typeof value === "object";
        if (imagesOnly && (!isObject || !isInlineImage(value as JsonObject))) {
          if (isObject) collect(value as Record<string, unknown>);
          continue;
        }
        if (
          !imagesOnly &&
          (Array.isArray(value) || (key === "response" && isObject))
        ) {
          collect(value as Record<string, unknown>);
          continue;
        }
        const serialized = JSON.stringify(value);
        const bytes =
          Buffer.byteLength(serialized) -
          Buffer.byteLength(TRUNCATED_TRACE_JSON);
        const encodedBytes =
          Buffer.byteLength(JSON.stringify(serialized)) -
          Buffer.byteLength(JSON.stringify(TRUNCATED_TRACE_JSON));
        if (bytes > 0 && encodedBytes > 0) {
          candidates.push({
            bytes,
            encodedBytes,
            replace: () => {
              (container as Record<string, unknown>)[key] = truncated;
            },
          });
        }
      }
    }
    collect(payload as Record<string, unknown>);
    candidates.sort((a, b) => b.bytes - a.bytes);
    for (const candidate of candidates) {
      if (traceJsonFits(bytes, encodedBytes)) break;
      candidate.replace();
      bytes -= candidate.bytes;
      encodedBytes -= candidate.encodedBytes;
    }
  }
  shrink(true);
  if (mode === "full" && !traceJsonFits(bytes, encodedBytes)) shrink(false);
  return traceJsonFits(bytes, encodedBytes) ? marked() : TRUNCATED_TRACE_JSON;
}
