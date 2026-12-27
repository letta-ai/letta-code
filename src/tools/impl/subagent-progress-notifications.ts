import {
  getSubagentById,
  getSubagentToolCount,
  subscribe,
} from "@/agent/subagent-state";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { heartbeatClock, startTaskHeartbeat } from "./task-heartbeat";
import { getLastTaskEventAt } from "./task-transcript";

export function startProgressNotifications(
  { subagentId, startTime }: { subagentId: string; startTime: Date },
  lifecycle: SubagentLifecycle,
  signal: AbortSignal,
  clock = heartbeatClock,
) {
  const startedAt = startTime.getTime();
  let lastEventAt = startedAt;
  let previous = getSubagentById(subagentId);
  let flushed = 0;
  const cancel = startTaskHeartbeat(startedAt, deliver, clock);
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    cancel();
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
    if (
      previous?.eventSeq !== state.eventSeq ||
      previous?.progressTextCount !== state.progressTextCount ||
      previous?.toolCalls.length !== state.toolCalls.length
    ) {
      lastEventAt = clock.now();
    }
    previous = state;
    return state;
  }

  function deliver(now: number) {
    const state = check();
    if (!state) return;
    const count = state.progressTextCount ?? 0;
    const text =
      count > flushed
        ? state.progressTexts
            ?.slice(flushed - count)
            .map((entry) => entry.text)
            .join("\n")
        : undefined;
    flushed = count;
    const latest = state.toolCalls.at(-1)?.name;
    const durationMs = now - startedAt;
    const fallback = latest
      ? `Latest tool: ${latest}`
      : `${Math.floor(durationMs / 1000)}s elapsed`;
    const eventAt = getLastTaskEventAt(subagentId) ?? lastEventAt;
    lifecycle.deliverProgress(
      text || fallback,
      {
        durationMs,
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
