import type WebSocket from "ws";
import {
  type BlockedCommand,
  parseBlockedCommands,
} from "@/permissions/org-command-policy";
import {
  type BlockedPath,
  parseBlockedPaths,
} from "@/permissions/org-file-policy";
import { isRecord } from "@/utils/type-guards";

export const MAX_INBOUND_FRAME_BYTES = 24 * 1024 * 1024;

export function commandRejection(type: string | undefined) {
  if (type === "input") return { type: "input_accepted", accepted: false };
  if (type === "input_batch")
    return { type: "input_batch_accepted", results: [] };
  return { type: type ? `${type}_response` : "error", success: false };
}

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

export type ServerLifecycleMessage =
  | { type: "pong" }
  | { type: "file_policy_update"; blocked_paths: BlockedPath[] }
  | { type: "command_policy_update"; blocked_commands: BlockedCommand[] };

export function readListenerLifecycle(
  value: unknown,
): ListenerReadyMessage | ServerLifecycleMessage | null {
  if ((value as { type?: unknown } | null)?.type === "pong")
    return { type: "pong" };
  if (isRecord(value) && value.type === "command_policy_update") {
    const blocked_commands = parseBlockedCommands(value.blocked_commands);
    return blocked_commands ? { type: value.type, blocked_commands } : null;
  }
  if (isRecord(value) && value.type === "file_policy_update") {
    const blocked_paths = parseBlockedPaths(value.blocked_paths);
    return blocked_paths ? { type: value.type, blocked_paths } : null;
  }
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
