import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { runWithRuntimeContext } from "@/runtime-context";
import { loadRenderedSkillContent, wrapSkillPrompt } from "@/tools/impl/skill";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { getPendingControlRequestCount } from "@/websocket/listener/runtime";
import type { ListenerTransport } from "@/websocket/listener/transport";
import { handleIncomingMessage } from "@/websocket/listener/turn";
import type {
  ConversationRuntime,
  StartListenerOptions,
} from "@/websocket/listener/types";

export async function runSkillCommand(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  options: {
    skill: string;
    request: string;
    actingUserId?: string;
    onStatusChange?: StartListenerOptions["onStatusChange"];
    connectionId?: string;
  },
) {
  const { agentId, conversationId, listener } = runtime;
  const { skill, request, actingUserId, onStatusChange, connectionId } =
    options;
  const scope = { agent_id: agentId, conversation_id: conversationId };
  const checkIdle = () => {
    if (getPendingControlRequestCount(listener, scope))
      throw new Error(
        "Resolve pending approvals before starting this command.",
      );
    if (runtime.turnLifecycle.snapshot().kind !== "idle")
      throw new Error(
        "Finish or interrupt the current turn before starting this command.",
      );
  };
  checkIdle();
  const skillContent = await runWithRuntimeContext(
    {
      agentId,
      conversationId,
      actingUserId,
      workingDirectory: getConversationWorkingDirectory(
        listener,
        agentId,
        conversationId,
      ),
      skillSources: runtime.skillSources,
      bundledSkills: runtime.bundledSkills,
    },
    () =>
      loadRenderedSkillContent(skill, {
        agentId: agentId ?? undefined,
        allowDisabledModelInvocation: true,
      }),
  );
  checkIdle();
  await handleIncomingMessage(
    {
      type: "message",
      agentId,
      conversationId,
      actingUserId,
      messages: [
        {
          type: "message",
          role: "user",
          content: [
            {
              type: "text",
              text: wrapSkillPrompt(
                skill,
                skillContent,
                `${SYSTEM_REMINDER_OPEN}\n${request}\n${SYSTEM_REMINDER_CLOSE}`,
              ),
            },
          ],
          otid: crypto.randomUUID(),
        },
      ],
    },
    socket,
    runtime,
    onStatusChange,
    connectionId,
  );
}
