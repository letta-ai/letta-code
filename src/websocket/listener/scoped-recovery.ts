import { debugWarn } from "@/utils/debug";
import { getActiveRuntime } from "./runtime";
import type { ListenerRuntime } from "./types";

type Work = { flight?: Promise<void>; timer?: ReturnType<typeof setTimeout> };
const schedules = new WeakMap<ListenerRuntime, Map<string, Work>>();
export function runScopedRecovery(
  listener: ListenerRuntime,
  key: string,
  backoff: boolean,
  retryDelay: number,
  work: () => Promise<number | null>,
  initialDelay?: number,
): Promise<void> {
  let scopes = schedules.get(listener);
  if (!scopes) {
    scopes = new Map();
    schedules.set(listener, scopes);
  }
  let slot = scopes.get(key);
  if (slot?.flight) return slot.flight;
  if (slot?.timer) {
    if (backoff) return Promise.resolve();
    clearTimeout(slot.timer);
    slot.timer = undefined;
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
    slot.timer = setTimeout(() => {
      scopes.delete(key);
      if (
        getActiveRuntime() === listener &&
        !listener.intentionallyClosed &&
        listener.connectionGeneration === generation
      )
        void runScopedRecovery(listener, key, false, retryDelay, work).catch(
          (error) =>
            debugWarn("recovery", "Scoped recovery retry failed", error),
        );
    }, delay);
    slot.timer.unref?.();
  };
  if (initialDelay !== undefined) {
    retry(initialDelay);
    if (!slot.timer) scopes.delete(key);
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
      if (!slot.timer) scopes.delete(key);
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
