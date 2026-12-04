import type WebSocket from "ws";
import { getParsedRuntimeScope } from "./inbound-runtime-scope";
import { safeSocketSend } from "./socket-send";
import { MAX_INBOUND_FRAME_BYTES, rawDataByteLength } from "./wire-json";

const MAX_ENVELOPE_MEMBER_CHARS = 8192;
const DECODE_CHUNK_BYTES = 64 * 1024;

function* textChunks(data: WebSocket.RawData | string) {
  if (typeof data === "string") {
    yield data;
    return;
  }
  const decoder = new TextDecoder();
  const parts = Array.isArray(data)
    ? data
    : [Buffer.isBuffer(data) ? data : new Uint8Array(data)];
  for (const part of parts) {
    for (let i = 0; i < part.length; i += DECODE_CHUNK_BYTES)
      yield decoder.decode(part.subarray(i, i + DECODE_CHUNK_BYTES), {
        stream: true,
      });
  }
  yield decoder.decode();
}

function* boundedRootMembers(data: WebSocket.RawData | string) {
  const member = new Uint16Array(MAX_ENVELOPE_MEMBER_CHARS);
  const stringBoundary = /["\\]/g;
  let length = 0,
    depth = 0,
    quoted = false,
    escaped = false;
  for (const chunk of textChunks(data)) {
    for (let i = 0; i < chunk.length; i++) {
      if (quoted && !escaped && length > member.length) {
        stringBoundary.lastIndex = i;
        const boundary = stringBoundary.exec(chunk);
        if (!boundary) break;
        i = boundary.index;
      }
      const ch = chunk[i];
      if (depth === 0) {
        if (ch === "{") depth++;
        else if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n")
          return;
        continue;
      }
      if (!quoted && depth === 1 && (ch === "," || ch === "}")) {
        if (length <= member.length)
          yield String.fromCharCode(...member.subarray(0, length));
        if (ch === "}") return;
        length = 0;
        continue;
      }
      if (length < member.length) member[length] = chunk.charCodeAt(i);
      length++;
      if (escaped) escaped = false;
      else if (ch === '"') quoted = !quoted;
      else if (quoted) escaped = ch === "\\";
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
    }
  }
}

function readEnvelope(data: WebSocket.RawData | string) {
  const envelope: { type?: string; request_id?: string; runtime?: unknown } =
    {};
  for (const member of boundedRootMembers(data)) {
    try {
      const field = JSON.parse(`{${member}}`);
      if (
        typeof field.type === "string" &&
        /^[a-z][a-z0-9_]{0,63}$/.test(field.type)
      )
        envelope.type = field.type;
      if (typeof field.request_id === "string")
        envelope.request_id = field.request_id;
      if (Object.hasOwn(field, "runtime")) envelope.runtime = field.runtime;
    } catch {}
  }
  return envelope;
}

export function rejectOversizedFrame(
  socket: WebSocket,
  data: WebSocket.RawData | string,
): boolean {
  if (rawDataByteLength(data) <= MAX_INBOUND_FRAME_BYTES) return false;
  const envelope = readEnvelope(data);
  const input = envelope.type === "input";
  const error = `Inbound frame exceeds the ${MAX_INBOUND_FRAME_BYTES}-byte limit`;
  safeSocketSend(
    socket,
    {
      type: input
        ? "input_accepted"
        : envelope.type
          ? `${envelope.type}_response`
          : "error",
      request_id: envelope.request_id,
      runtime: getParsedRuntimeScope(envelope),
      ...(input ? { accepted: false } : { success: false }),
      error,
    },
    "oversized_inbound_frame",
    "listener_ingress",
  );
  return true;
}
