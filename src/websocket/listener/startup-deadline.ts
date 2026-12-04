import { debugLog } from "@/utils/debug";
import type { ListenerTransport } from "./transport";
import type { ListenerRuntime, StartListenerOptions } from "./types";

export function listenerStartupDeadlineMs(): number {
  const configured = Number(process.env.LETTA_LISTENER_STARTUP_DEADLINE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

export function startListenerStartupDeadline(
  runtime: ListenerRuntime,
  transport: ListenerTransport,
  opts: Pick<StartListenerOptions, "onLog">,
  enabled = true,
): () => void {
  const socket = runtime.socket;
  if (!enabled || !socket || socket !== transport) return () => {};
  const deadlineMs = listenerStartupDeadlineMs();
  const clear = (): void => {
    clearTimeout(timer);
    socket.off("close", clear);
  };
  const timer = setTimeout(() => {
    clear();
    if (runtime.socket !== socket || runtime.intentionallyClosed) return;
    const message = `Listener startup did not finish within ${deadlineMs}ms; reconnecting`;
    try {
      if (opts.onLog) opts.onLog(message);
      else debugLog("Listen", message);
    } finally {
      socket.terminate();
    }
  }, deadlineMs);
  socket.once("close", clear);
  timer.unref();
  return clear;
}
