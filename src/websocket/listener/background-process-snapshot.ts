import {
  backgroundProcesses,
  backgroundScopeKey,
  backgroundTasks,
} from "@/tools/impl/process_manager";
import { getWorkflowExecution } from "@/tools/workflow/execution-registry";
import type { BackgroundProcessSummary } from "@/types/protocol_v2";

const snapshots = new WeakMap<
  object,
  {
    tasks: object;
    processRevision: number;
    taskRevision: number;
    value: BackgroundProcessSummary[];
  }
>();

function isNonPersistentMonitor(process: BackgroundProcessSummary): boolean {
  return process.kind === "monitor" && process.persistent !== true;
}

export function countNonPersistentMonitors(
  processes: BackgroundProcessSummary[],
): number {
  return processes.filter(isNonPersistentMonitor).length;
}

export function hasRunningBackgroundWork(
  agentId: string | null,
  conversationId: string,
): boolean {
  return buildBackgroundProcessSnapshot(agentId, conversationId).some(
    (process) => process.kind === "bash" || isNonPersistentMonitor(process),
  );
}

export function buildBackgroundProcessSnapshot(
  agentId?: string | null,
  conversationId = "default",
): BackgroundProcessSummary[] {
  if (agentId === null && conversationId === "default") return [];
  const key =
    agentId === undefined ? null : backgroundScopeKey(agentId, conversationId);
  const processes = key ? backgroundProcesses.group(key) : backgroundProcesses;
  const tasks = key ? backgroundTasks.group(key) : backgroundTasks;
  const processRevision = key
    ? backgroundProcesses.groupRevision(key)
    : backgroundProcesses.revision;
  const taskRevision = key
    ? backgroundTasks.groupRevision(key)
    : backgroundTasks.revision;
  const owner = processes.size ? processes : tasks;
  const previous = snapshots.get(owner);
  if (
    previous?.tasks === tasks &&
    previous.processRevision === processRevision &&
    previous.taskRevision === taskRevision
  )
    return previous.value;
  const bashProcesses: BackgroundProcessSummary[] = Array.from(
    processes.entries(),
  )
    .filter(
      ([processId, proc]) =>
        proc.kind !== "monitor" &&
        proc.kind !== "workflow" &&
        proc.kind !== "tool" &&
        !processId.startsWith("code_mode_") &&
        proc.status === "running",
    )
    .map(([processId, proc]) => ({
      process_id: processId,
      kind: "bash",
      command: proc.command,
      started_at_ms: proc.startTime?.getTime() ?? null,
      status: proc.status,
      exit_code: proc.exitCode,
    }));

  const monitorProcesses: BackgroundProcessSummary[] = Array.from(
    processes.entries(),
  )
    .filter(([, proc]) => proc.kind === "monitor" && proc.status === "running")
    .map(([processId, proc]) => ({
      process_id: processId,
      kind: "monitor",
      description: proc.description ?? proc.command,
      source: proc.monitorSource ?? "command",
      started_at_ms: proc.startTime?.getTime() ?? 0,
      status: "running",
      persistent: proc.persistent ?? false,
    }));

  const workflowProcesses: BackgroundProcessSummary[] = Array.from(
    processes.entries(),
  )
    .filter(([, proc]) => proc.kind === "workflow" && proc.status === "running")
    .map(([processId, proc]): BackgroundProcessSummary => {
      const execution = getWorkflowExecution(processId);
      return {
        process_id: processId,
        kind: "workflow",
        description: proc.description ?? proc.command,
        started_at_ms: proc.startTime?.getTime() ?? 0,
        status: "running",
        ...(execution
          ? {
              progress: {
                agents_total: execution.agentsTotal,
                agents_done: execution.agentsDone,
                agents_failed: execution.agentsFailed,
                agents_running: execution.agentsRunning,
                total_tokens: execution.totalTokens,
                phases: execution.phases.map(({ title, agents }) => ({
                  title,
                  agents_total: agents.length,
                  agents_done: agents.filter((a) => a.status === "done").length,
                  agents_failed: agents.filter((a) => a.status === "error")
                    .length,
                  agents_running: agents.filter((a) => a.status === "running")
                    .length,
                  total_tokens: agents.reduce(
                    (sum, a) => sum + (a.totalTokens ?? 0),
                    0,
                  ),
                })),
              },
            }
          : {}),
      };
    });

  const taskProcesses: BackgroundProcessSummary[] = Array.from(tasks.entries())
    .filter(([, task]) => task.status === "running")
    .map(([processId, task]) => ({
      process_id: processId,
      kind: "agent_task",
      task_type: task.displayType ?? task.subagentType,
      description: task.description,
      started_at_ms: task.startTime.getTime(),
      status: task.status,
      subagent_id: task.subagentId,
      ...(task.error ? { error: task.error } : {}),
    }));

  const value = [
    ...bashProcesses,
    ...monitorProcesses,
    ...workflowProcesses,
    ...taskProcesses,
  ].sort((a, b) => {
    const aStart = a.started_at_ms ?? 0;
    const bStart = b.started_at_ms ?? 0;
    return bStart - aStart;
  });
  snapshots.set(owner, { tasks, processRevision, taskRevision, value });
  return value;
}
