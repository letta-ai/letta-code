import { AsyncLocalStorage } from "node:async_hooks";
import { nextOutboundEventSeq } from "./outbound-order";
import { WIRE_LIMITS } from "./outbound-scheduler";
import { enqueueOutboundFrame } from "./outbound-wire";
import type { ListenerTransport } from "./transport";

export const WIRE_EVENT_SEQ_BYTES = 32;

export type WireScope = {
  agent_id?: string | null;
  conversation_id?: string | null;
};
export const inboundWireContext = new AsyncLocalStorage<{
  scope: WireScope | null;
  origin: ListenerTransport;
  signal: AbortSignal;
}>();
export function wireScopeKey(scope?: WireScope | null): string {
  return scope
    ? JSON.stringify([
        scope.agent_id ?? null,
        scope.conversation_id ?? "default",
      ])
    : "";
}

export class WireBudgetExceededError extends Error {
  constructor() {
    super("Outbound frame exceeds the wire byte budget");
  }
}

export function encodeWireJson(
  value: unknown,
  maxBytes: number = WIRE_LIMITS.SCOPE_BYTES,
): string {
  let budget = maxBytes;
  const body =
    value && typeof value === "object" && "event_seq" in value
      ? { ...value, event_seq: undefined }
      : value;
  const json = JSON.stringify(body, (key, item: unknown) => {
    budget -= 1 + key.length + (typeof item === "string" ? item.length : 0);
    if (budget < 0) throw new WireBudgetExceededError();
    return item;
  });
  if (
    typeof json !== "string" ||
    !json.startsWith("{") ||
    Buffer.byteLength(json) > maxBytes
  )
    throw new WireBudgetExceededError();
  return json;
}

export function sendWirePayload(
  transport: ListenerTransport,
  payload: string,
  typeLabel: string,
  options: {
    scope?: WireScope | null;
    onError?: (error: unknown) => void;
    failure?: boolean;
    disconnectOnOverflow?: boolean;
    canSend?: () => boolean;
  } = {},
) {
  const body = payload.slice(0, -1);
  const context = inboundWireContext.getStore();
  const signal = context?.origin === transport ? context.signal : undefined;
  return enqueueOutboundFrame(transport, {
    typeLabel,
    frameClass: "critical",
    control: true,
    failure: options.failure,
    disconnectOnOverflow: options.disconnectOnOverflow,
    scope: wireScopeKey(options.scope ?? context?.scope),
    bytes: Buffer.byteLength(payload) + WIRE_EVENT_SEQ_BYTES,
    build: () =>
      signal?.aborted || (options.canSend && !options.canSend())
        ? null
        : {
            payload: `${body}${body === "{" ? "" : ","}"event_seq":${nextOutboundEventSeq(transport)}}`,
            perfKey: typeLabel,
          },
    onSendError: options.onError,
  });
}
