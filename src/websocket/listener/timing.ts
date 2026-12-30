import { debugLog } from "@/utils/debug";

export const inputRequestId = Symbol("inputRequestId");

type Log = (message: string) => void;

export function logListenerTiming(log: Log | undefined, fields: object): void {
  try {
    const line = JSON.stringify(fields);
    if (log) log(line);
    else debugLog("Listen", line);
  } catch {}
}

export class ListenerTurnTiming {
  private readonly startedAt = performance.now();
  private readonly queueWaitMs: number | null;
  warmupMs = 0;
  memfsSyncMs: number | null = null;
  remindersAndMcpMs = 0;
  toolContextMs = 0;

  constructor(receivedAt?: number) {
    this.queueWaitMs =
      receivedAt === undefined ? null : Math.max(0, Date.now() - receivedAt);
  }

  finishSetup(
    log: Log | undefined,
    conversationId: string,
    requestId?: string,
  ) {
    let reported = false;
    const setupMs = Math.round(performance.now() - this.startedAt);
    return (otid?: string | null) => {
      if (reported) return;
      reported = true;
      const totalMs = Math.round(performance.now() - this.startedAt);
      logListenerTiming(log, {
        event: "listener_turn_prep",
        conversation_id: conversationId,
        request_id: requestId ?? null,
        otid: otid ?? null,
        queue_wait_ms: this.queueWaitMs,
        warmup_ms: this.warmupMs,
        memfs_sync_ms: this.memfsSyncMs,
        reminders_and_mcp_ms: this.remindersAndMcpMs,
        tool_context_ms: this.toolContextMs,
        prepare_listener_turn_ms: setupMs,
        total_turn_prep_ms: totalMs,
        queue_to_send_ms:
          this.queueWaitMs === null ? null : this.queueWaitMs + totalMs,
      });
    };
  }
}
