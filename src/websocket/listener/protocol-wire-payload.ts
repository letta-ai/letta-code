import type { RuntimeScope, WsProtocolMessage } from "@/types/protocol_v2";
import { debugLog } from "@/utils/debug";
import { createLifecycleMessageBase } from "./lifecycle-message";
import { nextOutboundEventSeq } from "./outbound-order";
import { WIRE_LIMITS } from "./outbound-scheduler";
import { getConversationRuntime, safeEmitWsEvent } from "./runtime";
import type { ListenerTransport } from "./transport";
import type { ListenerRuntime } from "./types";
import { encodeWireJson, WireBudgetExceededError } from "./wire-payload";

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

export function encodeProtocolWireBody(
  message: OutboundProtocolMessage,
  runtime: RuntimeScope<string | null>,
  idempotencyKey?: string,
) {
  const stampBytes = 160 + Buffer.byteLength(idempotencyKey ?? "");
  const maxBytes =
    message.type === "stream_delta"
      ? WIRE_LIMITS.SCOPE_BYTES - stampBytes
      : WIRE_LIMITS.SCOPE_BYTES;
  function encode(candidate: OutboundProtocolMessage) {
    try {
      const json = encodeWireJson({ ...candidate, runtime }, maxBytes);
      const body = json.slice(0, -1);
      return {
        message: candidate,
        body,
        bytes: Buffer.byteLength(body) + stampBytes,
      };
    } catch (error) {
      if (
        candidate.type === "stream_delta" &&
        error instanceof WireBudgetExceededError
      )
        return null;
      throw error;
    }
  }

  const encoded = encode(message);
  if (encoded || message.type !== "stream_delta") return encoded;

  const { delta } = message;
  if (
    delta.message_type === "tool_return_message" &&
    delta.tool_returns?.length
  ) {
    const tool_returns = delta.tool_returns.map(({ tool_call_id, status }) => ({
      tool_call_id,
      status,
      tool_return: "… [display truncated]",
    }));
    const compact = encode({ ...message, delta: { ...delta, tool_returns } });
    if (compact) return compact;
  }
  return encode({
    ...message,
    delta: {
      ...createLifecycleMessageBase("status"),
      level: "warning" as const,
      message: "A stream update was too large to display.",
    },
  });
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
