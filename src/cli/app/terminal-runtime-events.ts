import WebSocket from "ws";
import { isRecord } from "@/utils/type-guards";

export function terminalSocket(
  receive: (event: Record<string, unknown>) => void,
) {
  return class TerminalSocket extends WebSocket {
    constructor(address: string, options?: WebSocket.ClientOptions) {
      super(address, options);
      this.on("message", (data) => {
        const text = data.toString();
        if (
          !text.includes('"update_subagent_state"') &&
          !text.includes('"turn_finished"') &&
          !text.includes('"update_queue"') &&
          !text.includes('"skills_updated"') &&
          !text.includes('"memory_sync_warning"')
        )
          return;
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
