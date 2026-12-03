import type { ListenerRuntime } from "@/websocket/listener/types";

const executors = new WeakMap<ListenerRuntime, Set<Promise<void>>>();

export function holdJournalExecutor(
  listener: ListenerRuntime,
): (() => void) | undefined {
  if (
    !listener.acceptedInputDispositionLedger?.journal &&
    process.env.LETTA_LISTENER_STATE_JOURNAL !== "1"
  )
    return;
  if (listener.intentionallyClosed)
    throw new Error("Listener executor is stopping");
  const active = executors.get(listener) ?? new Set<Promise<void>>();
  executors.set(listener, active);
  const done = Promise.withResolvers<void>();
  active.add(done.promise);
  return () => {
    active.delete(done.promise);
    done.resolve();
  };
}

export async function runJournalExecutor<T>(
  listener: ListenerRuntime,
  task: () => Promise<T>,
): Promise<T> {
  const release = holdJournalExecutor(listener);
  try {
    return await task();
  } finally {
    release?.();
  }
}

export function drainJournalExecutors(
  listener: ListenerRuntime,
): Promise<unknown> {
  return Promise.allSettled([
    ...(executors.get(listener) ?? []),
    ...Array.from(
      listener.conversationRuntimes.values(),
      (runtime) => runtime.messageQueue,
    ),
  ]);
}

export function bindJournalExecutor(
  listener: ListenerRuntime,
  detach: (name: string, task: () => Promise<void>) => void,
): typeof detach {
  return (name, task) => detach(name, () => runJournalExecutor(listener, task));
}
