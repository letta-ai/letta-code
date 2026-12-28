import { inheritForkClientSkillsBaseline } from "@/agent/client-skills-baseline";
import { updateConversationLLMConfig } from "@/agent/modify";
import type { Backend } from "@/backend";
import { prepareForkDeliveredReminders } from "@/reminders/delivered-reminders";
import { settingsManager } from "@/settings-manager";
import { DISPATCH_CONVERSATION_TAG } from "@/utils/subagent-launch-marker";
import type { SubagentConfig } from ".";
import { applySubagentReasoningEffort } from "./reasoning-effort";
import {
  type ForkModelOverride,
  getPrimaryAgentModelHandle,
  resolveForkModelOverride,
} from "./subagent-model";

export async function inheritForkToolset(
  agentId: string,
  parentConversationId: string,
  forkConversationId: string,
): Promise<void> {
  const parentToolset = settingsManager.getToolsetPreference(
    agentId,
    parentConversationId,
  );
  if (parentToolset !== "auto") {
    settingsManager.setToolsetPreference(
      agentId,
      parentToolset,
      forkConversationId,
    );
  }
  const clientPreferences = settingsManager.getClientPreferences(
    agentId,
    parentConversationId,
  );
  if (clientPreferences.toolset) {
    settingsManager.setClientPreferences(
      agentId,
      forkConversationId,
      clientPreferences,
    );
  } else if (parentToolset === "auto") {
    return;
  }
  await settingsManager.flush();
}

interface ForkParentConversationParams {
  backend: Backend;
  parentAgentId: string;
  parentConversationId: string;
  config: SubagentConfig;
  model?: string;
  reasoningEffort?: string | null;
  signal?: AbortSignal;
}

interface ForkParentConversationDependencies {
  resolveModelOverride?: () => Promise<ForkModelOverride | null>;
  updateConversationModel?: (
    conversationId: string,
    modelHandle: string,
    updateArgs?: Record<string, unknown>,
  ) => Promise<unknown>;
  inheritToolset?: typeof inheritForkToolset;
}

export async function forkParentConversation(
  params: ForkParentConversationParams,
  dependencies: ForkParentConversationDependencies = {},
) {
  let parentEffort: string | undefined;
  const modelOverride = await (
    dependencies.resolveModelOverride ??
    (async () => {
      const parent = await getPrimaryAgentModelHandle({
        agentId: params.parentAgentId,
        conversationId: params.parentConversationId,
      });
      parentEffort = parent.reasoningEffort;
      return resolveForkModelOverride({
        userModel: params.model,
        recommendedModel: params.config.recommendedModel,
        recommendedModelSource: params.config.recommendedModelSource,
        parentModelHandle: parent.handle,
      });
    })
  )();

  const seedReminders = await prepareForkDeliveredReminders(
    params.backend,
    params.parentAgentId,
    params.parentConversationId,
  );
  const forkedConversation = await params.backend.forkConversation(
    params.parentConversationId,
    {
      ...(params.parentConversationId === "default"
        ? { agentId: params.parentAgentId }
        : {}),
      hidden: true,
      isSubagent: true,
      ...(params.config.dispatchWorker
        ? { tags: [DISPATCH_CONVERSATION_TAG] }
        : {}),
      signal: params.signal,
    },
  );

  try {
    if (modelOverride) {
      const updateConversationModel =
        dependencies.updateConversationModel ?? updateConversationLLMConfig;
      await updateConversationModel(
        forkedConversation.id,
        modelOverride.modelHandle,
        modelOverride.updateArgs,
      );
    }
    const effort =
      params.reasoningEffort === null
        ? modelOverride
          ? parentEffort
          : undefined
        : params.reasoningEffort;
    await applySubagentReasoningEffort(
      params.backend,
      params.parentAgentId,
      forkedConversation.id,
      effort,
    );
    await (dependencies.inheritToolset ?? inheritForkToolset)(
      params.parentAgentId,
      params.parentConversationId,
      forkedConversation.id,
    );
    await seedReminders?.(forkedConversation.id);
    inheritForkClientSkillsBaseline(
      params.backend,
      {
        agentId: params.parentAgentId,
        conversationId: params.parentConversationId,
      },
      { conversationId: forkedConversation.id },
    );
  } catch (error) {
    await params.backend
      .deleteConversation?.(forkedConversation.id)
      .catch(() => undefined);
    throw error;
  }

  return forkedConversation;
}
