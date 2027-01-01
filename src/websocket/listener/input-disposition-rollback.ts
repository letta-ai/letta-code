import { deleteCurrentEntry, getLedger } from "./input-disposition";
import type { ConversationRuntime, InputDispositionReservation } from "./types";

export function rollbackInputDisposition(
  runtime: ConversationRuntime,
  reservation: InputDispositionReservation | undefined,
): boolean {
  if (!reservation) return true;
  const ledger = getLedger(runtime.listener);
  const entry = ledger.entries.get(reservation.key);
  if (!entry || entry.disposition !== null) return true;
  deleteCurrentEntry(ledger, reservation.key, reservation.generation);
  return true;
}
