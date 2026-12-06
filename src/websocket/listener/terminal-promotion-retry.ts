import { PERMANENT_LEGACY_AUTHORITY_QUARANTINE_EXPIRY } from "@/websocket/listener/input-disposition-retention";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import type { ListenerRuntime } from "@/websocket/listener/types";

type Scope = { agentId: string | null; conversationId: string };
type Retry = { timer?: ReturnType<typeof setTimeout>; delay: number };
type Expiry = { timer: ReturnType<typeof setTimeout>; at: number };

const retries = new WeakMap<ListenerRuntime, Map<string, Retry>>();
const expirations = new WeakMap<ListenerRuntime, Map<string, Expiry>>();

function promotionKey(listener: ListenerRuntime, scope?: Scope) {
  return scope && listener.acceptedInputDispositionLedger?.journal
    ? getConversationRuntimeKey(scope.agentId, scope.conversationId)
    : "";
}

export function scheduleRetiredAuthorityCleanup(
  listener: ListenerRuntime,
  expiresAt: number,
  scope?: Scope,
): void {
  const slots = expirations.get(listener) ?? new Map<string, Expiry>();
  const key = promotionKey(listener, scope);
  const prior = slots.get(key);
  if (prior && prior.at <= expiresAt) return;
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(
    () => {
      slots.delete(key);
      if (!listener.intentionallyClosed)
        listener.promotePreparedInputTerminals?.(scope);
    },
    Math.max(0, expiresAt - Date.now() + 1),
  );
  timer.unref();
  slots.set(key, { timer, at: expiresAt });
  expirations.set(listener, slots);
}

export function scheduleLegacyAuthorityQuarantineCleanup(
  listener: ListenerRuntime,
  expiresAt: number,
  scope?: Scope,
): void {
  if (expiresAt !== PERMANENT_LEGACY_AUTHORITY_QUARANTINE_EXPIRY)
    scheduleRetiredAuthorityCleanup(listener, expiresAt, scope);
}

export function schedulePreparedTerminalPromotion(
  listener: ListenerRuntime,
  scope?: Scope,
): void {
  if (
    !listener.promotePreparedInputTerminals ||
    (listener.acceptedInputDispositionLedger?.journal && !scope)
  )
    return;
  const slots = retries.get(listener) ?? new Map<string, Retry>();
  const key = promotionKey(listener, scope);
  const slot = slots.get(key) ?? { delay: 25 };
  if (slot.timer) return;
  slot.timer = setTimeout(() => {
    slot.timer = undefined;
    if (!listener.intentionallyClosed)
      listener.promotePreparedInputTerminals?.(key ? scope : undefined);
  }, slot.delay);
  slot.timer.unref();
  slot.delay = Math.min(1000, slot.delay * 2);
  slots.set(key, slot);
  retries.set(listener, slots);
}

export function resetPreparedTerminalPromotionRetry(
  listener: ListenerRuntime,
  scope?: Scope,
): void {
  const slots = retries.get(listener);
  const key = promotionKey(listener, scope);
  const slot = slots?.get(key);
  if (slot?.timer) clearTimeout(slot.timer);
  slots?.delete(key);
}

export function clearPreparedTerminalPromotionTimers(
  listener: ListenerRuntime,
): void {
  for (const slot of retries.get(listener)?.values() ?? [])
    clearTimeout(slot.timer);
  for (const slot of expirations.get(listener)?.values() ?? [])
    clearTimeout(slot.timer);
  retries.delete(listener);
  expirations.delete(listener);
}
