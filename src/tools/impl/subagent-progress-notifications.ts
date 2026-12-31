import {
  getSubagentById,
  getSubagentToolCount,
  subscribe,
} from "@/agent/subagent-state";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { heartbeatClock, startTaskHeartbeat } from "./task-heartbeat";
import { getLastTaskEventAt, type TaskEvent } from "./task-transcript";

const UNPHASED_SETTLE_MS = 250;

export function startProgressNotifications(
  { subagentId, startTime }: { subagentId: string; startTime: Date },
  lifecycle: SubagentLifecycle,
  signal: AbortSignal,
  clock = heartbeatClock,
) {
  const startedAt = startTime.getTime();
  let lastEventAt = startedAt;
  let previous = getSubagentById(subagentId);
  let pending: { text: string; cancel: () => void } | undefined;
  const cancel = startTaskHeartbeat(startedAt, deliver, clock);
  let stopped = false;

  function cancelPending() {
    pending?.cancel();
    pending = undefined;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    cancel();
    cancelPending();
    unsubscribeWaiting();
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

  function onEvent(event: TaskEvent) {
    if (stopped || lifecycle.waiting || event.type === "notification") return;
    flush();
    if (event.type !== "text" || event.phase === "final_answer") return;
    if (event.phase) deliver(clock.now(), event.text);
    else
      pending = {
        text: event.text,
        cancel: clock.schedule(flush, UNPHASED_SETTLE_MS),
      };
  }

  function flush() {
    if (!pending) return;
    const { text } = pending;
    cancelPending();
    deliver(clock.now(), text);
  }

  function deliver(now: number, text?: string) {
    if (pending) return;
    const state = check();
    if (!state) return;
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
      text ? "assistant" : "heartbeat",
    );
  }

  const unsubscribe = subscribe(check);
  const unsubscribeWaiting = lifecycle.onWaiting(cancelPending);
  signal.addEventListener("abort", stop, { once: true });
  lifecycle.onTerminal(stop);
  check();
  return { stop, onEvent };
}
