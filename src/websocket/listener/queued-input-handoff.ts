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

type Dispatch = (name: string, task: () => Promise<void>) => void;

export function withDirectInputHandoff(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
  dispatch: Dispatch,
  admit: (dispatch: Dispatch) => void | Promise<void>,
): void | Promise<void> {
  if (!runtime.listener.acceptedInputDispositionLedger.journal || !reservation)
    return admit(dispatch);
  const release = holdQueuedInputHandoff(runtime, reservation);
  let dispatched = false;
  const finish = () => {
    if (!dispatched) release();
  };
  try {
    const result = admit((name, task) => {
      dispatch(name, async () => {
        try {
          await task();
        } finally {
          release();
        }
      });
      dispatched = true;
    });
    if (result) return result.finally(finish);
    finish();
  } catch (error) {
    finish();
    throw error;
  }
}
