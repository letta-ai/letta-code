import type WebSocket from "ws";

export const MAX_INBOUND_FRAME_BYTES = 24 * 1024 * 1024;

export function rawDataByteLength(data: WebSocket.RawData | string): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Array.isArray(data))
    return data.reduce((n, part) => n + part.byteLength, 0);
  return data.byteLength;
}

const decoded = new WeakMap<object, unknown>();
export function decodeWireJson(data: WebSocket.RawData | string): unknown {
  if (typeof data !== "string" && decoded.has(data)) return decoded.get(data);
  let value: unknown = null;
  if (rawDataByteLength(data) <= MAX_INBOUND_FRAME_BYTES) {
    try {
      const text =
        typeof data === "string"
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString()
            : Buffer.isBuffer(data)
              ? data.toString()
              : Buffer.from(data).toString();
      value = JSON.parse(text);
    } catch {}
  }
  if (typeof data !== "string") decoded.set(data, value);
  return value;
}

export interface ListenerReadyMessage {
  type: "listener_ready";
  connection_generation: string;
  connection_attempt: number;
}

export type ServerLifecycleMessage = { type: "pong" };

export function readListenerLifecycle(
  value: unknown,
): ListenerReadyMessage | ServerLifecycleMessage | null {
  if ((value as { type?: unknown } | null)?.type === "pong")
    return { type: "pong" };
  const frame = value as Partial<ListenerReadyMessage> | null;
  return frame?.type === "listener_ready" &&
    typeof frame.connection_generation === "string" &&
    typeof frame.connection_attempt === "number" &&
    Number.isInteger(frame.connection_attempt) &&
    frame.connection_attempt > 0
    ? (frame as ListenerReadyMessage)
    : null;
}

export function parseListenerReadyMessage(data: WebSocket.RawData) {
  const frame = readListenerLifecycle(decodeWireJson(data));
  return frame?.type === "listener_ready" ? frame : null;
}

export function parseServerLifecycleMessage(data: WebSocket.RawData) {
  const frame = readListenerLifecycle(decodeWireJson(data));
  return frame?.type === "pong" ? frame : null;
}
