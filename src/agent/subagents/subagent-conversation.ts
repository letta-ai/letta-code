import type { ConversationCreateBody } from "@/backend/backend";
import {
  DISPATCH_CONVERSATION_TAG,
  SUBAGENT_LAUNCH_TOOL_ENV,
  SUBAGENT_SUMMARY_ENV,
} from "@/utils/subagent-launch-marker";

export const NO_BASE_TOOL_SUBAGENT_TYPES = new Set([
  "reflection",
  "memory",
  "init",
]);

export async function createSubagentConversation(
  cloudBackend: boolean,
  parentConversationId: string | undefined,
  agentId: string,
  create: (body: ConversationCreateBody) => Promise<{ id: string }>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (
    !cloudBackend ||
    !parentConversationId ||
    parentConversationId === "default"
  ) {
    return "default";
  }
  const summary = env[SUBAGENT_SUMMARY_ENV]?.trim();
  const body: ConversationCreateBody & {
    parent_conversation_id: string;
    is_subagent: boolean;
  } = {
    agent_id: agentId,
    parent_conversation_id: parentConversationId,
    is_subagent: true,
    ...(env[SUBAGENT_LAUNCH_TOOL_ENV] === "dispatch"
      ? { hidden: true, tags: [DISPATCH_CONVERSATION_TAG] }
      : {}),
    ...(summary ? { summary } : {}),
  };
  return (await create(body)).id;
}
