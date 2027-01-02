import { isTaskCrudTool } from "@/cli/helpers/tool-name-mapping";
import { isRecord } from "@/utils/type-guards";

export type TaskTodo = {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
};

type TaskToolRow = {
  id: string;
  name?: string;
  argsText?: string;
  resultText?: string;
  resultOk?: boolean;
};

function parseRecord(text?: string): Record<string, unknown> | undefined {
  if (!text) return;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function applyTask(
  tasks: Map<string, TaskTodo>,
  record: Record<string, unknown>,
) {
  const { taskId, subject, status } = record;
  if (typeof taskId !== "string" || !taskId) return false;
  if (status === "deleted") {
    tasks.delete(taskId);
    return true;
  }
  const previous = tasks.get(taskId);
  tasks.set(taskId, {
    id: taskId,
    content:
      typeof subject === "string" ? subject : (previous?.content ?? taskId),
    status:
      status === "in_progress" || status === "completed" || status === "pending"
        ? status
        : (previous?.status ?? "pending"),
  });
  return true;
}

export function projectTaskTodos(rows: Iterable<TaskToolRow>) {
  const tasks = new Map<string, TaskTodo>();
  const snapshots = new Map<string, TaskTodo[]>();
  for (const row of rows) {
    if (!row.name || !isTaskCrudTool(row.name) || row.resultOk === false)
      continue;
    const envelope = parseRecord(row.resultText);
    const result =
      typeof envelope?.message === "string"
        ? parseRecord(envelope.message)
        : envelope;
    if (!result) continue;

    if (Array.isArray(result.tasks)) {
      tasks.clear();
      for (const record of result.tasks) {
        if (isRecord(record)) applyTask(tasks, record);
      }
    } else if (!applyTask(tasks, { ...parseRecord(row.argsText), ...result })) {
      continue;
    }
    snapshots.set(row.id, [...tasks.values()]);
  }
  return snapshots;
}
