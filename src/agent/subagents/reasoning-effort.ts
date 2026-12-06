import { buildModelSettings } from "@/agent/modify";
import type { Backend } from "@/backend";
import { isRecord } from "@/utils/type-guards";
import {
  getModelHandleFromAgent,
  readSubagentReasoningEffort,
} from "./subagent-model";

export const SUBAGENT_REASONING_EFFORT_ENV = "LETTA_SUBAGENT_REASONING_EFFORT";

export function mergeSubagentReasoningEffort(
  model: string,
  modelSettings: Record<string, unknown>,
  effort: string,
  localModelCatalog: boolean,
): Record<string, unknown> {
  const settings = { ...modelSettings };
  const reasoningSettings = buildModelSettings(
    model,
    {
      reasoning_effort: effort,
      provider_type: settings.provider_type,
    },
    localModelCatalog,
  );
  for (const key of [
    "reasoning",
    "reasoning_effort",
    "effort",
    "thinking",
    "thinking_config",
  ] as const) {
    if (!isRecord(reasoningSettings) || !(key in reasoningSettings)) continue;
    const old = settings[key];
    const value = reasoningSettings[key];
    settings[key] =
      isRecord(old) && isRecord(value) ? { ...old, ...value } : value;
  }
  if (
    reasoningSettings.provider_type === "anthropic" &&
    !("effort" in reasoningSettings)
  )
    settings.effort = effort;
  settings.provider_type ??= reasoningSettings.provider_type;
  return settings;
}

export async function applySubagentReasoningEffort(
  backend: Pick<
    Backend,
    | "capabilities"
    | "retrieveAgent"
    | "retrieveConversation"
    | "updateAgent"
    | "updateConversation"
  >,
  agentId: string | null,
  conversationId: string,
  effort: string | undefined,
): Promise<void> {
  if (effort === undefined) return;
  const conversation =
    conversationId === "default"
      ? undefined
      : await backend.retrieveConversation(conversationId);
  if (conversation && readSubagentReasoningEffort(conversation) === effort)
    return;
  const agent =
    agentId === null || conversation?.agent_id === null
      ? undefined
      : await backend.retrieveAgent(agentId);
  const handle =
    (conversation && getModelHandleFromAgent(conversation)) ??
    (agent && getModelHandleFromAgent(agent));
  if (!handle)
    throw new Error(
      "Cannot set reasoning_effort because the Letta model could not be resolved",
    );
  const raw = conversation?.model_settings ?? agent?.model_settings;
  const settings = mergeSubagentReasoningEffort(
    handle,
    isRecord(raw) ? raw : {},
    effort,
    backend.capabilities.localModelCatalog,
  );
  if (conversation) {
    await backend.updateConversation(conversation.id, {
      model_settings: settings,
    } as Parameters<typeof backend.updateConversation>[1]);
  } else if (agentId !== null) {
    await backend.updateAgent(agentId, {
      model_settings: settings,
    } as Parameters<typeof backend.updateAgent>[1]);
  }
}
