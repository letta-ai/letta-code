import {
  MAX_ACCEPTED_INPUT_DISPOSITIONS,
  MAX_ACCEPTED_INPUT_DISPOSITIONS_PER_SCOPE,
  MAX_PENDING_INPUT_BYTES,
  MAX_QUEUED_INPUT_BYTES,
} from "@/websocket/listener/input-disposition-schema";
import type { ListenerRuntime } from "@/websocket/listener/types";

export function waitForOutput(value: unknown): void | Promise<void> {
  if (value instanceof Promise) return value.then(() => {});
}
type AdmissionLane = { tail: Promise<void>; bytes: number; requests: number };
const admissions = new WeakMap<
  ListenerRuntime,
  { lanes: Map<string, AdmissionLane>; bytes: number; requests: number }
>();

export function inputConnectionGuard(
  listener: ListenerRuntime,
  id: string,
): () => boolean {
  const owner = listener.connections.get(id);
  return () =>
    !listener.intentionallyClosed &&
    listener.connections.get(id) === owner &&
    !owner?.cancellation.signal.aborted;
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
    lane.bytes + bytes > 2 * MAX_QUEUED_INPUT_BYTES ||
    pending.bytes + bytes > MAX_PENDING_INPUT_BYTES ||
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
