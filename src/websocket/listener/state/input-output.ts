import { trackBoundaryError } from "@/telemetry/error-reporting";
import {
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_DURABLE_QUEUED_INPUT_BYTES,
  MAX_INPUT_DISPOSITION_STORE_BYTES,
} from "@/websocket/listener/input-disposition-schema";
import type { CommitTicket } from "@/websocket/listener/state/journal-values";
import type {
  ListenerMessageRouting,
  ListenerRuntime,
} from "@/websocket/listener/types";

type Output = () => unknown;
export function waitForOutput(value: unknown): void | Promise<void> {
  if (value instanceof Promise) return value.then(() => {});
}
type AdmissionLane = { tail: Promise<void>; bytes: number; requests: number };
const admissions = new WeakMap<
  ListenerRuntime,
  { lanes: Map<string, AdmissionLane>; bytes: number; requests: number }
>();

export function afterInputCommit(
  listener: ListenerRuntime,
  scope: string,
  output: Output,
  current?: () => boolean,
  ticket?: CommitTicket,
): void | Promise<void> {
  const journal = listener.acceptedInputDispositionLedger?.journal;
  if (!journal) return waitForOutput(output());
  return journal.store
    .durable(ticket ?? journal.store.scopeTicket(scope))
    .then(() => {
      journal.store.lease.assertHeld();
      if (!listener.intentionallyClosed && (!current || current()))
        return waitForOutput(output());
    });
}

export function inputConnectionGuard(
  listener: ListenerRuntime,
  id: string,
): () => boolean {
  const owner = listener.connections.get(id);
  return () =>
    listener.connections.get(id) === owner &&
    !owner?.cancellation.signal.aborted;
}

export function publishCommittedQueue(
  listener: ListenerRuntime,
  scope: string,
  routing: ListenerMessageRouting,
  emit: () => void,
): void {
  const current =
    routing.type === "ToConnection"
      ? inputConnectionGuard(listener, routing.connectionId)
      : undefined;
  const done = afterInputCommit(listener, scope, emit, current);
  if (done)
    void done.catch((error) =>
      trackBoundaryError({
        errorType: "listener_queue_commit_failed",
        error,
        context: "listener_queue_update",
      }),
    );
}

export function serializeInputAdmission(
  listener: ListenerRuntime,
  scope: string,
  bytes: number,
  run: () => Promise<void>,
): Promise<void> {
  const pending = admissions.get(listener) ?? {
    lanes: new Map<string, AdmissionLane>(),
    bytes: 0,
    requests: 0,
  };
  const lane = pending.lanes.get(scope) ?? {
    tail: Promise.resolve(),
    bytes: 0,
    requests: 0,
  };
  if (
    lane.bytes + bytes > 2 * MAX_DURABLE_QUEUED_INPUT_BYTES ||
    pending.bytes + bytes > MAX_INPUT_DISPOSITION_STORE_BYTES ||
    lane.requests >= MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE ||
    pending.requests >= MAX_ACCEPTED_INPUT_DISPOSITIONS
  )
    return Promise.reject(
      new Error("Input admission backlog is full. Retry this request."),
    );
  admissions.set(listener, pending);
  pending.lanes.set(scope, lane);
  pending.bytes += bytes;
  pending.requests++;
  lane.bytes += bytes;
  lane.requests++;
  const next = lane.tail.catch(() => {}).then(run);
  lane.tail = next;
  return next.finally(() => {
    pending.bytes -= bytes;
    pending.requests--;
    lane.bytes -= bytes;
    if (--lane.requests === 0) pending.lanes.delete(scope);
  });
}
