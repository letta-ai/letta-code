import { isMemoryWorkerSession } from "@/agent/subagents/memory-worker-session";
import { buildAgentSendReminder } from "@/backend/api/agent-message";

export function buildHeadlessSenderReminder(
  isAgentLaunch: boolean,
  fromAgentId?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (isAgentLaunch && isMemoryWorkerSession(env)) {
    return `<system-reminder>\nYou are performing background memory repair in an isolated worktree. Repair only the reported Git conflict or validation error and commit your changes without pushing. Your final report stays in the background task log; it is not sent to the primary agent or user. Report only the files and commits changed, or an unresolved blocker.\n</system-reminder>\n\n`;
  }
  return buildAgentSendReminder(
    isAgentLaunch
      ? {
          agentId: env.LETTA_PARENT_AGENT_ID,
          conversationId: env.LETTA_PARENT_CONVERSATION_ID,
        }
      : { agentId: fromAgentId },
    false,
  );
}
