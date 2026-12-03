import type { RuntimeScope, WsProtocolMessage } from "@/types/protocol_v2";
import { debugLog } from "@/utils/debug";
import { createLifecycleMessageBase } from "./lifecycle-message";
import { nextOutboundEventSeq } from "./outbound-order";
import { getConversationRuntime, safeEmitWsEvent } from "./runtime";
import type { ListenerTransport } from "./transport";
import type { ListenerRuntime } from "./types";

export type OutboundProtocolMessage = WsProtocolMessage extends infer TMessage
  ? TMessage extends WsProtocolMessage
    ? Omit<TMessage, "runtime" | "event_seq" | "emitted_at" | "idempotency_key">
    : never
  : never;

function getProtocolPerfKey(
  message: Omit<
    WsProtocolMessage,
    "runtime" | "event_seq" | "emitted_at" | "idempotency_key"
  >,
): string {
  if (message.type === "stream_delta" && "delta" in message) {
    const delta = message.delta as { message_type?: unknown };
    return `${message.type}:${String(delta.message_type ?? "unknown")}`;
  }
  return message.type;
}

export function buildProtocolWirePayload(
  message: OutboundProtocolMessage,
  runtimeScope: RuntimeScope<string | null>,
  listener: ListenerRuntime | null,
  transport: ListenerTransport,
  body: string,
  idempotencyKey?: string,
) {
  const eventSeq = nextOutboundEventSeq(transport, listener);
  const stamp = {
    event_seq: eventSeq,
    emitted_at: new Date().toISOString(),
    idempotency_key:
      idempotencyKey ?? `${message.type}:${eventSeq}:${crypto.randomUUID()}`,
  };
  return {
    payload: `${body},${JSON.stringify(stamp).slice(1)}`,
    perfKey: getProtocolPerfKey(message),
    onSent: () => {
      debugLog("Listen V2", `Emitting ${message.type} (seq=${eventSeq})`);
      safeEmitWsEvent("send", "protocol", {
        ...message,
        runtime: runtimeScope,
        ...stamp,
      });
    },
  };
}

export function createWireResyncNotice(
  listener: ListenerRuntime | null,
  scope: RuntimeScope<string | null>,
  reason: "capacity" | "gate",
): OutboundProtocolMessage {
  const owner =
    listener &&
    getConversationRuntime(listener, scope.agent_id, scope.conversation_id);
  if (reason === "capacity" && owner?.turnLifecycle.currentLease)
    owner.turnLifecycle.requestCancellation({ cause: "transport" });
  return {
    type: "stream_delta",
    delta: {
      ...createLifecycleMessageBase("loop_error"),
      message:
        reason === "capacity"
          ? "Outbound capacity exceeded for this conversation. Sync to recover its state."
          : "A pending update could not be delivered. Sync to recover this conversation.",
      stop_reason: "error",
      is_terminal: false,
    },
  };
}
