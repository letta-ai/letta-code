import type { ScheduleRecoveryRetry } from "./scoped-recovery";

export function createRecoveryScheduler() {
  const pending = new Map<() => Promise<void>, number>();
  const scheduleRetry: ScheduleRecoveryRetry = (run, delay) => {
    pending.set(run, delay);
    return () => pending.delete(run);
  };
  return {
    scheduleRetry,
    get delays() {
      return [...pending.values()];
    },
    async runNext() {
      const run = pending.keys().next().value;
      if (!run) throw new Error("No recovery retry scheduled");
      pending.delete(run);
      await run();
    },
  };
}
