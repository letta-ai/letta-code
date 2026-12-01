import { backgroundTasks } from "./process_manager";

export async function shutdownBackgroundMemoryTasks(
  exitCode: number,
): Promise<void> {
  const cancel = exitCode !== 0;
  const finished = new Set<Promise<void>>();
  for (;;) {
    const pending = [...backgroundTasks.values()]
      .filter((task) => task.subagentType === "memory")
      .map((task) => {
        if (cancel) task.abortController?.abort();
        return task.completion;
      })
      .filter((completion): completion is Promise<void> =>
        Boolean(completion && !finished.has(completion)),
      );
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
    for (const completion of pending) finished.add(completion);
  }
}
