import { debugWarn } from "@/utils/debug";
import { getActiveRuntime } from "./runtime";
import type { ListenerRuntime } from "./types";

export type ScheduleRecoveryRetry = (
  run: () => Promise<void>,
  delay: number,
) => () => void;

function scheduleTimer(run: () => Promise<void>, delay: number) {
  const timer = setTimeout(run, delay);
  timer.unref?.();
  return () => clearTimeout(timer);
}

type Work = { flight?: Promise<void>; cancelRetry?: () => void };
const schedules = new WeakMap<ListenerRuntime, Map<string, Work>>();
export function runScopedRecovery(
  listener: ListenerRuntime,
  key: string,
  backoff: boolean,
  retryDelay: number,
  work: () => Promise<number | null>,
  {
    initialDelay,
    scheduleRetry = scheduleTimer,
  }: { initialDelay?: number; scheduleRetry?: ScheduleRecoveryRetry } = {},
): Promise<void> {
  let scopes = schedules.get(listener);
  if (!scopes) {
    scopes = new Map();
    schedules.set(listener, scopes);
  }
  let slot = scopes.get(key);
  if (slot?.flight) return slot.flight;
  if (slot?.cancelRetry) {
    if (backoff) return Promise.resolve();
    slot.cancelRetry();
    slot.cancelRetry = undefined;
  }
  if (!slot) {
    slot = {};
    scopes.set(key, slot);
  }
  const generation = listener.connectionGeneration;
  const retry = (delay: number) => {
    if (
      !Number.isFinite(delay) ||
      listener.intentionallyClosed ||
      listener.connectionGeneration !== generation
    )
      return;
    slot.cancelRetry = scheduleRetry(async () => {
      scopes.delete(key);
      if (
        getActiveRuntime() === listener &&
        !listener.intentionallyClosed &&
        listener.connectionGeneration === generation
      )
        await runScopedRecovery(listener, key, false, retryDelay, work, {
          scheduleRetry,
        }).catch((error) =>
          debugWarn("recovery", "Scoped recovery retry failed", error),
        );
    }, delay);
  };
  if (initialDelay !== undefined) {
    retry(initialDelay);
    if (!slot.cancelRetry) scopes.delete(key);
    return Promise.resolve();
  }
  slot.flight = work()
    .then(
      (delay) => {
        if (delay !== null) retry(delay);
      },
      (error) => {
        retry(retryDelay);
        throw error;
      },
    )
    .finally(() => {
      slot.flight = undefined;
      if (!slot.cancelRetry) scopes.delete(key);
    });
  return slot.flight;
}

export async function visitRecoveryScopes<T>(
  records: T[],
  visit: (record: T) => Promise<void>,
): Promise<void> {
  const pending = records.values();
  let failure: { error: unknown } | undefined;
  async function worker() {
    for (const record of pending) {
      try {
        await visit(record);
      } catch (error) {
        failure ??= { error };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, records.length) }, worker),
  );
  if (failure) throw failure.error;
}
