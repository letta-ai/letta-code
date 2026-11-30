import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type { LlmConfig } from "@letta-ai/letta-client/resources/models/models";
import type { StopReasonType } from "@letta-ai/letta-client/resources/runs/runs";
import { getModelInfo, type ModelReasoningEffort, models } from "@/agent/model";
import {
  mapModelHandleToLlmConfigPatch,
  normalizeModelHandleForRegistry,
  resolveModelHandleFromLlmConfig,
} from "@/agent/model-handles";
import { OPENAI_COMPATIBLE_PROXY_UPDATE_ARG } from "@/utils/openai-endpoint";
import { ERROR_FEEDBACK_HINT, PROVIDER_STATUS_PAGES } from "./constants";

export function deriveReasoningEffort(
  modelSettings: AgentState["model_settings"] | undefined | null,
  llmConfig: LlmConfig | null | undefined,
): ModelReasoningEffort | null {
  if (modelSettings && "provider_type" in modelSettings) {
    const providerType = modelSettings.provider_type as string | undefined;
    if (
      (providerType === "openai" ||
        providerType === "openai-codex" ||
        providerType === "chatgpt_oauth") &&
      "reasoning" in modelSettings
    ) {
      const reasoning = modelSettings.reasoning;
      if (reasoning === null) return null;
      if (typeof reasoning === "object" && "reasoning_effort" in reasoning) {
        const re = (reasoning as { reasoning_effort?: string | null })
          .reasoning_effort;
        if (re === null) return null;
        if (
          re === "none" ||
          re === "minimal" ||
          re === "low" ||
          re === "medium" ||
          re === "high" ||
          re === "xhigh" ||
          re === "max"
        )
          return re;
      }
    }

    if (providerType === "anthropic" || providerType === "bedrock") {
      const effort = (modelSettings as { effort?: string | null }).effort;
      if (effort === "low" || effort === "medium" || effort === "high")
        return effort;
      if (effort === "xhigh" || effort === "max")
        return effort as ModelReasoningEffort;
    }
  }
  const re = llmConfig?.reasoning_effort as string | null | undefined;
  if (
    re === "none" ||
    re === "minimal" ||
    re === "low" ||
    re === "medium" ||
    re === "high" ||
    re === "xhigh" ||
    re === "max"
  )
    return re as ModelReasoningEffort;
  if (
    (llmConfig as { enable_reasoner?: boolean | null })?.enable_reasoner ===
    false
  )
    return "none";
  return null;
}

export function reasoningEffortLlmConfigPatch(
  modelSettings: AgentState["model_settings"] | null | undefined,
  llmConfig: LlmConfig | null | undefined,
): { reasoning_effort?: ModelReasoningEffort | null } {
  const effort = deriveReasoningEffort(modelSettings, llmConfig);
  if (typeof effort === "string") {
    return { reasoning_effort: effort };
  }
  if (
    modelSettings?.provider_type === "openai" &&
    Object.hasOwn(modelSettings, "reasoning") &&
    modelSettings.reasoning === null
  ) {
    return { reasoning_effort: null };
  }
  return {};
}

export function inferReasoningEffortFromModelPreset(
  modelId: string | null | undefined,
  modelHandle: string | null | undefined,
): ModelReasoningEffort | null {
  const modelInfo =
    (modelId ? getModelInfo(modelId) : null) ??
    (modelHandle ? getModelInfo(modelHandle) : null);
  const presetEffort = (
    modelInfo?.updateArgs as { reasoning_effort?: unknown } | undefined
  )?.reasoning_effort;

  if (
    presetEffort === "none" ||
    presetEffort === "minimal" ||
    presetEffort === "low" ||
    presetEffort === "medium" ||
    presetEffort === "high" ||
    presetEffort === "xhigh" ||
    presetEffort === "max"
  ) {
    return presetEffort;
  }

  return null;
}

export function resolveModelSelectionReasoningHandle(
  modelHandle: string,
  registryHandle: string,
): string {
  return models.some((model) => model.handle === modelHandle)
    ? modelHandle
    : registryHandle;
}

export function buildModelHandleFromLlmConfig(
  llmConfig: LlmConfig | null | undefined,
): string | null {
  return resolveModelHandleFromLlmConfig(llmConfig);
}

export function getPreferredAgentModelHandle(
  agent: Pick<AgentState, "model" | "llm_config"> | null | undefined,
): string | null {
  if (!agent) return null;
  if (typeof agent.model === "string" && agent.model.length > 0) {
    return agent.model;
  }
  return buildModelHandleFromLlmConfig(agent.llm_config);
}

export function providerTypeFromModelSettings(
  modelSettings: unknown,
): string | null {
  if (
    typeof modelSettings !== "object" ||
    modelSettings === null ||
    !("provider_type" in modelSettings)
  ) {
    return null;
  }
  const providerType = (modelSettings as { provider_type?: unknown })
    .provider_type;
  return typeof providerType === "string" && providerType.length > 0
    ? providerType
    : null;
}

export function toolsetProviderTypeFromSettings(
  modelSettings: unknown,
): string | null {
  if (
    typeof modelSettings === "object" &&
    modelSettings !== null &&
    (modelSettings as Record<string, unknown>)[
      OPENAI_COMPATIBLE_PROXY_UPDATE_ARG
    ] === true
  ) {
    return "openai-compatible";
  }
  return providerTypeFromModelSettings(modelSettings);
}

export function providerTypeFromUpdateArgs(
  updateArgs: Record<string, unknown> | undefined | null,
): string | null {
  const providerType = updateArgs?.provider_type;
  return typeof providerType === "string" && providerType.length > 0
    ? providerType
    : null;
}

export function mapHandleToLlmConfigPatch(
  modelHandle: string,
  providerType?: string | null,
): Partial<LlmConfig> {
  return mapModelHandleToLlmConfigPatch(
    modelHandle,
    providerType,
  ) as Partial<LlmConfig>;
}

export function getErrorHintForStopReason(
  stopReason: StopReasonType | null,
  currentModelId: string | null,
  modelEndpointType?: string | null,
  currentModelHandle?: string | null,
): string {
  if (stopReason !== "llm_api_error") {
    return ERROR_FEEDBACK_HINT;
  }

  const isAutoModel = currentModelId?.startsWith("auto") ?? false;
  const normalizedModelHandle =
    normalizeModelHandleForRegistry(currentModelHandle);
  const modelProvider = normalizedModelHandle?.split("/", 1)[0];
  const endpointStatusInfo = modelEndpointType
    ? PROVIDER_STATUS_PAGES[modelEndpointType]
    : undefined;
  const isOpenAiStatus = endpointStatusInfo?.name === "OpenAI";
  const isOpenAiModel =
    !modelProvider ||
    modelProvider === "openai" ||
    modelProvider === "openai-codex";
  const statusInfo =
    endpointStatusInfo && !isAutoModel && (!isOpenAiStatus || isOpenAiModel)
      ? endpointStatusInfo
      : undefined;

  if (statusInfo) {
    return [
      `Downstream provider (${statusInfo.name}) is experiencing errors — check ${statusInfo.url} for additional information`,
      `(note that the official status page may not be reliable / up-to-date).`,
      `Use /model to swap to a model from a different provider, or try again later.`,
    ].join(" ");
  }

  return `Downstream provider is experiencing errors. Use /model to swap to a model from a different provider, or try again later.`;
}
