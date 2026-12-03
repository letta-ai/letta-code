import { AsyncLocalStorage } from "node:async_hooks";
import { WIRE_LIMITS } from "./outbound-scheduler";
import { enqueueOutboundFrame } from "./outbound-wire";
import type { ListenerTransport } from "./transport";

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

export function encodeWireJson(value: unknown): string {
  let budget = WIRE_LIMITS.SCOPE_BYTES as number;
  const json = JSON.stringify(value, (key, item: unknown) => {
    budget -= 1 + key.length + (typeof item === "string" ? item.length : 0);
    if (budget < 0)
      throw new Error("Outbound frame exceeds the wire byte budget");
    return item;
  });
  if (
    typeof json !== "string" ||
    Buffer.byteLength(json) > WIRE_LIMITS.SCOPE_BYTES
  )
    throw new Error("Outbound frame exceeds the wire byte budget");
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
    canSend?: () => boolean;
  } = {},
) {
  const context = inboundWireContext.getStore();
  const signal = context?.origin === transport ? context.signal : undefined;
  return enqueueOutboundFrame(transport, {
    typeLabel,
    frameClass: "critical",
    control: true,
    failure: options.failure,
    scope: wireScopeKey(options.scope ?? context?.scope),
    bytes: Buffer.byteLength(payload),
    build: () =>
      signal?.aborted || (options.canSend && !options.canSend())
        ? null
        : { payload, perfKey: typeLabel },
    onSendError: options.onError,
  });
}
