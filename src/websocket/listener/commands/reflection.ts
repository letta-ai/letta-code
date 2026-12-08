import type WebSocket from "ws";
import { buildReflectionMemoryScope } from "@/agent/memory-worktree";
import { requestCloudReflectionRun } from "@/agent/reflection-runs";
import { parseReflectCommandArgs } from "@/cli/helpers/reflect-command";
import {
  emitReflectionRunEnd,
  emitReflectionRunStart,
  finalizeReflectionMemoryWorktreeLaunch,
  getReflectionMergeLaunchOptions,
  launchReflectionSubagent,
  prepareReflectionMemoryWorktreeLaunch,
  releaseReflectionLaunch,
  tryReserveReflectionLaunch,
} from "@/cli/helpers/reflection-launcher";
import {
  buildMultiReflectionPayload,
  buildReflectionAutoPayload,
  buildReflectionSelectorPrompt,
  finalizeMultiReflectionPayload,
  type MultiReflectionPayload,
  readReflectionAutoSelection,
} from "@/cli/helpers/reflection-transcript";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { spawnBackgroundSubagentTask } from "@/tools/impl/task";
import { debugWarn } from "@/utils/debug";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import { emitCanonicalMessageDelta } from "@/websocket/listener/protocol-outbound";
import { escapeTaskNotificationSummary } from "@/websocket/listener/turn-events";
import type { ConversationRuntime } from "@/websocket/listener/types";

type ReflectionCommandContext = {
  agentId: string;
  conversationId: string;
  listener: ConversationRuntime["listener"];
  notify: (message: string, reflectionAgentId?: string | null) => void;
};

async function launchSelectedReflection(
  context: ReflectionCommandContext,
  payload: MultiReflectionPayload,
  instruction?: string,
) {
  const { agentId, conversationId, listener, notify } = context;
  const { worktree, reflectionPrompt } =
    await prepareReflectionMemoryWorktreeLaunch({ agentId, instruction });

  const finalize = async (
    success: boolean,
    error?: string,
    subagentAgentId?: string,
    model?: string | null,
  ) => {
    const { completionMessage, completionSuccess } =
      await finalizeReflectionMemoryWorktreeLaunch({
        worktree,
        subagentSuccess: success,
        subagentError: error,
        subagentAgentId,
        agentId,
        conversationId,
        model,
        ...getReflectionMergeLaunchOptions(agentId),
        telemetryContext: { triggerSource: "manual" },
        recompileByConversation: listener.systemPromptRecompileByConversation,
        recompileQueuedByConversation:
          listener.queuedSystemPromptRecompileByConversation,
      });
    await finalizeMultiReflectionPayload(
      agentId,
      payload.manifest,
      completionSuccess,
    );
    notify(completionMessage, subagentAgentId);
  };

  let subagentId: string;
  try {
    ({ subagentId } = spawnBackgroundSubagentTask({
      subagentType: "reflection",
      prompt: reflectionPrompt,
      description: "Reflecting on selected transcripts",
      silentCompletion: true,
      transcriptPath: payload.payloadPath,
      memoryScope: buildReflectionMemoryScope(worktree),
      parentScope: { agentId, conversationId },
      onComplete: async ({
        success,
        error,
        agentId: reflectionAgentId,
        model,
      }) => {
        try {
          emitReflectionRunEnd({
            triggerSource: "manual",
            parentAgentId: agentId,
            conversationId,
            success,
            error,
            model,
            subagentId: reflectionAgentId ?? undefined,
          });
          await finalize(success, error, reflectionAgentId ?? undefined, model);
        } finally {
          releaseReflectionLaunch(agentId);
        }
      },
    }));
  } catch (error) {
    await finalize(
      false,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  emitReflectionRunStart({
    triggerSource: "manual",
    conversationId,
    subagentId,
    startMessageId: payload.startMessageId,
    endMessageId: payload.endMessageId,
  });
}

async function launchAutomaticSelection(
  context: ReflectionCommandContext,
  instruction?: string,
) {
  const { agentId, conversationId, notify } = context;
  const payload = await buildReflectionAutoPayload({
    agentId,
    currentConversationId: conversationId,
    instruction,
  });
  if (!payload)
    throw new Error("No transcript candidates found for auto selection.");

  spawnBackgroundSubagentTask({
    subagentType: "reflection",
    prompt: buildReflectionSelectorPrompt({ instruction }),
    description: "Selecting reflection transcripts",
    silentCompletion: true,
    transcriptPath: payload.candidatesPath,
    parentScope: { agentId, conversationId },
    onComplete: async ({ success, error, report }) => {
      try {
        if (!success) throw new Error(error ?? "Selector failed");
        const selectedConversations = await readReflectionAutoSelection({
          selectionReport: report,
          candidates: payload.candidates,
        });
        if (!selectedConversations.length)
          throw new Error("No transcript candidates were selected.");
        const selected = await buildMultiReflectionPayload({
          agentId,
          instruction,
          selectionPolicy: {
            mode: "auto-selected",
            selectedConversations,
            candidatesPath: payload.candidatesPath,
          },
        });
        if (!selected)
          throw new Error(
            "No transcript content was available for the selected conversations.",
          );
        await launchSelectedReflection(context, selected, instruction);
        notify(
          `Automatic reflection selected ${selectedConversations.length} transcript(s). Payload: ${selected.payloadPath}`,
        );
      } catch (error) {
        releaseReflectionLaunch(agentId);
        debugWarn("memory", "Automatic reflection selection failed", error);
        notify(
          `Automatic reflection selection failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });
  return `Reviewing ${payload.candidates.candidates.length} candidate transcript(s) for reflection. Candidates: ${payload.candidatesPath}`;
}

async function startSelectedReflection(
  context: ReflectionCommandContext,
  selection: Exclude<
    ReturnType<typeof parseReflectCommandArgs>,
    { kind: "single" }
  >,
) {
  const { agentId } = context;
  if (!settingsManager.isMemfsEnabled(agentId))
    throw new Error("Memory filesystem is not enabled.");
  if (!tryReserveReflectionLaunch(agentId))
    throw new Error("A reflection agent is already running in the background.");

  try {
    if (selection.kind === "auto")
      return await launchAutomaticSelection(context, selection.instruction);
    const payload = await buildMultiReflectionPayload({
      agentId,
      instruction: selection.instruction,
      selectionPolicy:
        selection.kind === "recent"
          ? { mode: "recent", limit: selection.limit }
          : {
              mode: "explicit-conversations",
              conversationIds: selection.conversationIds,
            },
    });
    if (!payload)
      throw new Error(
        "No transcript content found for the selected conversations.",
      );
    await launchSelectedReflection(context, payload, selection.instruction);
    return `Started reflection on ${payload.manifest.transcripts.length} transcript(s). Payload: ${payload.payloadPath}`;
  } catch (error) {
    releaseReflectionLaunch(agentId);
    throw error;
  }
}

export async function handleReflectCommand(
  socket: WebSocket,
  conversationRuntime: ConversationRuntime,
  args = "",
  actingUserId?: string,
): Promise<string> {
  const agentId = conversationRuntime.agentId;
  if (!agentId) throw new Error("No agent ID available for reflection.");
  const conversationId = conversationRuntime.conversationId;
  const listener = conversationRuntime.listener;
  const output = await requestCloudReflectionRun(
    { agentId, conversationId, actingUserId },
    args,
  );
  if (output !== null) return output;
  const parsed = parseReflectCommandArgs(`/reflect ${args}`);
  const notify: ReflectionCommandContext["notify"] = (
    completionMessage,
    reflectionAgentId,
  ) => {
    const reflectionAgentIdTag = reflectionAgentId
      ? `<reflection-agent-id>${escapeTaskNotificationSummary(reflectionAgentId)}</reflection-agent-id>`
      : "";
    emitCanonicalMessageDelta(
      socket,
      conversationRuntime,
      {
        type: "message",
        id: `user-msg-${crypto.randomUUID()}`,
        date: new Date().toISOString(),
        message_type: "user_message",
        content: [
          {
            type: "text",
            text: `<task-notification><summary>${escapeTaskNotificationSummary(completionMessage)}</summary>${reflectionAgentIdTag}</task-notification>`,
          },
        ],
      },
      { agent_id: agentId, conversation_id: conversationId },
    );
  };
  return runWithRuntimeContext(
    {
      agentId,
      conversationId,
      actingUserId,
      workingDirectory: getConversationWorkingDirectory(
        listener,
        agentId,
        conversationId,
      ),
      workspaceSandbox: conversationRuntime.workspaceSandbox,
      executionSettings: conversationRuntime.executionSettings,
    },
    async () => {
      if (parsed.kind !== "single")
        return startSelectedReflection(
          { agentId, conversationId, listener, notify },
          parsed,
        );
      const result = await launchReflectionSubagent(
        {
          instruction: parsed.instruction,
          agentId,
          conversationId,
          memfsEnabled: settingsManager.isMemfsEnabled(agentId),
          triggerSource: "manual",
          description: "Reflecting on conversation",
          recompileByConversation: listener.systemPromptRecompileByConversation,
          recompileQueuedByConversation:
            listener.queuedSystemPromptRecompileByConversation,
          onCompletionMessage: (message, result) =>
            notify(message, result.reflectionAgentId),
        },
        { isCutover: async () => false },
      );
      if (result.launched)
        return "Started a reflection pass for this conversation.";
      if (result.reason === "memfs_disabled") {
        return "Reflection needs the memory filesystem to be enabled for this agent.";
      }
      if (result.reason === "already_active") {
        return "A reflection agent is already running for this conversation.";
      }
      if (result.reason === "no_payload") {
        return "No new transcript content to reflect on for this conversation.";
      }
      return `Failed to start reflection: ${
        result.error instanceof Error
          ? result.error.message
          : String(result.error ?? "Unknown error")
      }`;
    },
  );
}
