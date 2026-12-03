import {
  recoverRecordedTurns,
  scheduleRecordedTurnRecovery,
} from "./recover-recorded-turn";
import { sweepExpiredTurnFinished } from "./turn-finished-replay";
import type { ListenerConnectionState, ListenerRuntime } from "./types";

type Discovery = { flight?: Promise<void>; anchor: ListenerConnectionState };
const discovery = new WeakMap<ListenerRuntime, Discovery>();

export function startConnectionRecovery(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
  recover = recoverRecordedTurns,
  restore: () => void,
  report: (error: unknown) => void,
): void {
  runtime.scheduleRecordedRecovery = () =>
    scheduleRecordedTurnRecovery(runtime, recover);
  let state = discovery.get(runtime);
  const primary = runtime.connectionId === connection.id;
  if (
    !state ||
    state.anchor.cancellation.signal.aborted ||
    (primary && state.anchor !== connection)
  ) {
    const started: Discovery = { anchor: connection };
    state = started;
    discovery.set(runtime, state);
    const flight = new Promise<void>((resolve) => setImmediate(resolve)).then(
      () => {
        const isCurrent = () =>
          !runtime.intentionallyClosed &&
          discovery.get(runtime) === started &&
          runtime.connections.size > 0;
        if (!isCurrent()) return;
        void sweepExpiredTurnFinished(undefined, isCurrent).catch(report);
        return recover(runtime);
      },
    );
    state.flight = flight
      .catch((error) => {
        report(error);
        scheduleRecordedTurnRecovery(runtime, recover);
      })
      .finally(() => {
        started.flight = undefined;
      });
    restore();
  }
  const background = state.flight;
  if (!background) return;
  connection.prepareIngressScope = (scope) =>
    scope
      ? () =>
          recover(
            runtime,
            {},
            { agentId: scope.agent_id, conversationId: scope.conversation_id },
          )
      : undefined;
  void background.finally(() => {
    connection.prepareIngressScope = undefined;
  });
}
