import { type Backend, getBackend } from "@/backend";
import type { SubagentLaunchResult } from "@/types/subagent-protocol";
import { subagentResultReminder } from "@/utils/task-notifications";
import { taskEventsFileFor } from "./task-transcript";

export function recordTaskSummary(
  conversationId: string | null | undefined,
  description: string,
  backend?: Pick<Backend, "updateConversation">,
): Promise<void> {
  const summary = description.trim();
  if (!conversationId || conversationId === "default" || !summary) {
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() =>
      (backend ?? getBackend()).updateConversation(conversationId, { summary }),
    )
    .then(() => undefined)
    .catch(() => undefined);
}

export function resolveTaskInput(
  args: { prompt?: unknown; description?: unknown },
  forked: boolean,
): { description: string; prompt: string } | { error: string } {
  const { prompt, description } = args;
  if (typeof description !== "string" || !description.trim()) {
    return { error: "description is required" };
  }
  if (typeof prompt === "string" && prompt.trim()) {
    return { description, prompt };
  }
  if (forked) return { description, prompt: description };
  return {
    error:
      "prompt is required unless the agent forks this conversation (fork_context)",
  };
}

export type TaskCompletionSummary =
  | string
  | ((result: {
      success: boolean;
      error?: string;
    }) => string | Promise<string>);

export async function resolveCompletionSummary(
  defaultSummary: string,
  completionSummary: TaskCompletionSummary | undefined,
  result: { success: boolean; error?: string },
): Promise<string> {
  if (!completionSummary) return defaultSummary;

  const resolved =
    typeof completionSummary === "function"
      ? await completionSummary(result)
      : completionSummary;

  const trimmed = resolved.trim();
  return trimmed.length > 0 ? trimmed : defaultSummary;
}

export function formatTaskLaunch(
  result: SubagentLaunchResult,
): string | { content: string; status: "error" } {
  if (!result.success)
    return { content: `Error: ${result.error}`, status: "error" };
  const agentIdLine = result.agent_id ? `\nAgent ID: ${result.agent_id}` : "";
  const conversationIdLine = result.conversation_id
    ? `\nConversation ID: ${result.conversation_id}`
    : "";
  return `Task running in background with task ID: ${result.task_id}${agentIdLine}${conversationIdLine}\nOutput file: ${result.output_file}\nEvent log: ${taskEventsFileFor(result.output_file)}\n\nYou will be notified automatically when this task completes — a <task-notification> message will be delivered with the result. No need to poll or sleep-wait; continue with your current work. To see what it is doing meanwhile, Read the output file: one line per tool call, tool result, and message, live. For exact details (full tool arguments and outputs, such as a command's error), read the event log.${subagentResultReminder()}`;
}
