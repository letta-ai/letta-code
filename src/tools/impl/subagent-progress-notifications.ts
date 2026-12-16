import {
  getSubagentById,
  getSubagentToolCount,
  subscribe,
} from "@/agent/subagent-state";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";

const cooldowns = [90_000, 180_000, 300_000] as const;

function schedule(callback: () => void, delay: number) {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

export function startProgressNotifications(
  { subagentId, startTime }: { subagentId: string; startTime: Date },
  lifecycle: SubagentLifecycle,
  signal: AbortSignal,
  clock = { now: Date.now, schedule },
) {
  const startedAt = startTime.getTime();
  let nextAt = startedAt + cooldowns[0];
  let interval = 0;
  let flushed = 0;
  let cancel: (() => void) | undefined;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    cancel?.();
    cancel = undefined;
    unsubscribe();
    signal.removeEventListener("abort", stop);
  }

  function check() {
    if (stopped) return;
    const state = getSubagentById(subagentId);
    if (
      !state ||
      state.status === "completed" ||
      state.status === "error" ||
      signal.aborted ||
      lifecycle.outcome
    )
      return stop();
    const count = state.progressTextCount ?? 0;
    if (cancel || count <= flushed || !state.progressTexts?.length) return;
    const now = clock.now();
    if (now < nextAt) {
      cancel = clock.schedule(() => {
        cancel = undefined;
        check();
      }, nextAt - now);
      return;
    }
    const entries = state.progressTexts.slice(flushed - count);
    flushed = count;
    if (lifecycle.waiting) return;

    interval += 1;
    nextAt = now + (cooldowns[interval] ?? cooldowns[2]);
    lifecycle.deliverProgress(entries.map((entry) => entry.text).join("\n"), {
      durationMs: now - startedAt,
      toolUses: getSubagentToolCount(state),
    });
  }

  const unsubscribe = subscribe(check);
  signal.addEventListener("abort", stop, { once: true });
  lifecycle.onTerminal(stop);
  check();
  return stop;
}
