import WebSocket from "ws";
import { isRecord } from "@/utils/type-guards";

const terminalEventTypes = [
  "update_subagent_state",
  "turn_finished",
  "update_queue",
  "skills_updated",
  "memory_sync_warning",
  "refusal_retry",
];
const eventMarkers = terminalEventTypes.map((type) => JSON.stringify(type));

export function isTerminalEvent(type: unknown): type is string {
  return typeof type === "string" && terminalEventTypes.includes(type);
}

export function terminalSocket(
  receive: (event: Record<string, unknown>) => void,
) {
  return class TerminalSocket extends WebSocket {
    constructor(address: string, options?: WebSocket.ClientOptions) {
      super(address, options);
      this.on("message", (data) => {
        const text = data.toString();
        if (!eventMarkers.some((marker) => text.includes(marker))) return;
        let event: unknown;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (!isRecord(event)) return;
        const delta = event.delta;
        if (
          event.type === "stream_delta" &&
          !event.subagent_id &&
          isRecord(delta) &&
          delta.event_type === "refusal_retry"
        ) {
          receive({ ...event, type: delta.event_type });
        } else if (
          event.type === "stream_delta" &&
          isRecord(delta) &&
          delta.message_type === "status" &&
          delta.kind === "memory_sync_warning" &&
          typeof delta.message === "string"
        ) {
          receive({ ...event, type: delta.kind, message: delta.message });
        } else {
          receive(event);
        }
      });
    }
  };
}
