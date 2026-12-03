import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import type {
  ConversationRuntime,
  InputDispositionReservation,
  InputIdentity,
  ListenerRuntime,
} from "./types";

const admitting = new WeakMap<ListenerRuntime, Set<string>>();

export function holdQueuedInputHandoff(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
): () => void {
  if (!reservation) return () => {};
  const held = admitting.get(runtime.listener) ?? new Set<string>();
  admitting.set(runtime.listener, held);
  held.add(reservation.key);
  return () => {
    held.delete(reservation.key);
  };
}

export function isQueuedInputHandoffHeld(
  runtime: ConversationRuntime,
  identity: InputIdentity,
): boolean {
  return (
    admitting
      .get(runtime.listener)
      ?.has(dispositionKey(runtime.key, identity)) ?? false
  );
}
