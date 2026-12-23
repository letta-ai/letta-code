import {
  getSubagentById,
  getSubagentToolCount,
  subscribe,
} from "@/agent/subagent-state";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { getLastTaskEventAt } from "./task-transcript";

const firstTextDelay = 90_000;
const quietDelay = 180_000;
const repeatDelay = 300_000;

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
  let nextAt = startedAt + quietDelay;
  let lastEventAt = startedAt;
  let previous = getSubagentById(subagentId);
  let sent = false;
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

  function scheduleCheck(delay: number) {
    cancel = clock.schedule(() => {
      cancel = undefined;
      check();
    }, delay);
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
    const now = clock.now();
    if (
      previous?.eventSeq !== state.eventSeq ||
      previous?.progressTextCount !== state.progressTextCount ||
      previous?.toolCalls.length !== state.toolCalls.length
    ) {
      lastEventAt = now;
    }
    previous = state;
    const texts = state.progressTexts ?? [];
    const hasText = count > flushed && texts.length > 0;
    if (!sent && hasText && nextAt > startedAt + firstTextDelay) {
      nextAt = startedAt + firstTextDelay;
      cancel?.();
      cancel = undefined;
    }
    if (cancel) return;
    if (now < nextAt) return scheduleCheck(nextAt - now);
    const entries = hasText ? texts.slice(flushed - count) : [];
    flushed = count;
    nextAt = now + (!sent && hasText ? quietDelay : repeatDelay);
    sent = true;
    scheduleCheck(nextAt - now);
    const eventAt = getLastTaskEventAt(subagentId) ?? lastEventAt;
    lifecycle.deliverProgress(
      entries.map((entry) => entry.text).join("\n"),
      {
        durationMs: now - startedAt,
        toolUses: getSubagentToolCount(state),
      },
      Math.max(0, now - eventAt),
    );
  }

  const unsubscribe = subscribe(check);
  signal.addEventListener("abort", stop, { once: true });
  lifecycle.onTerminal(stop);
  check();
  return stop;
}
