import { isLocalAgentId } from "@/agent/agent-id";
import { cronOccurrenceId, matchesIntendedOccurrence } from "./cron-fire";
import { editCronStore, hasLiveSchedulerOwner } from "./cron-store";
import { type CronTask, projectTaskQueued } from "./cron-task-data";
import { formatCronPrompt } from "./prompt";
import { safeAppendCronRunLogForTask } from "./run-log";

export async function fireShadowCronTask(
  taskId: string,
  intendedOccurrence: Date,
  enqueue: (task: CronTask, text: string) => void,
): Promise<void> {
  const fired = await editCronStore(async (draft) => {
    const task = draft.data.tasks.find((t) => t.id === taskId);
    const id = cronOccurrenceId(taskId, intendedOccurrence, "automatic");
    if (
      !task ||
      task.status !== "active" ||
      task.last_occurrence_id === id ||
      !matchesIntendedOccurrence(task, intendedOccurrence) ||
      (await hasLiveSchedulerOwner(
        draft.data,
        isLocalAgentId(task.agent_id) ? "local" : "cloud",
      ))
    )
      return;
    const now = new Date();
    enqueue(
      task,
      formatCronPrompt(task, { intendedOccurrence, schedulerNow: now }),
    );
    projectTaskQueued(task, "automatic", now);
    task.last_occurrence_id = id;
    draft.changed = true;
    return { task, now };
  });
  if (fired)
    await safeAppendCronRunLogForTask(fired.task, {
      status: "ok",
      runAtMs: fired.now.getTime(),
      scheduledFor: fired.task.scheduled_for,
      firedAt: fired.now.toISOString(),
    });
}
