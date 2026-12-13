import type { SubagentLaunchResult } from "@/types/subagent-protocol";
import { subagentResultReminder } from "@/utils/task-notifications.js";
import { taskEventsFileFor } from "./task-transcript";

export function formatTaskLaunch(
  result: SubagentLaunchResult,
):
  | { content: string; status: "success"; launchReceipt: true }
  | { content: string; status: "error" } {
  if (!result.success)
    return { content: `Error: ${result.error}`, status: "error" };
  const agentIdLine = result.agent_id ? `\nAgent ID: ${result.agent_id}` : "";
  const conversationIdLine = result.conversation_id
    ? `\nConversation ID: ${result.conversation_id}`
    : "";
  const content = `Task running in background with task ID: ${result.task_id}${agentIdLine}${conversationIdLine}\nOutput file: ${result.output_file}\nEvent log: ${taskEventsFileFor(result.output_file)}\n\nYou will be notified automatically when this task completes — a <task-notification> message will be delivered with the result. No need to poll or sleep-wait; continue with your current work. If the task fails or appears stuck, inspect the output file or event log for details.${subagentResultReminder()}`;
  return { content, status: "success", launchReceipt: true };
}
