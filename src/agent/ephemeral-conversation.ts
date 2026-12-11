import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import { getModelContextWindow } from "@/agent/available-models";
import { buildCreateAgentRequest } from "@/agent/create-agent-request";
import { getModelUpdateArgs } from "@/agent/model";
import type { MemoryPromptMode } from "@/agent/prompt-assets";
import { ensureModelCatalogLoaded } from "@/agent/remote-model-catalog";
import { resolveEphemeralSubagentLink } from "@/agent/subagents/ephemeral-subagent";
import {
  mergeSubagentReasoningEffort,
  SUBAGENT_REASONING_EFFORT_ENV,
} from "@/agent/subagents/reasoning-effort";
import {
  type ParentModelLimits,
  resolveSameModelLimits,
  subagentModelLimitsFromEnv,
} from "@/agent/subagents/subagent-model";
import { resolveAndBuildSystemPrompt } from "@/agent/system-prompt-resolution";
import { type Backend, getBackend } from "@/backend";
import {
  createEphemeralConversation as createEphemeralConversationRequest,
  type EphemeralConversationCreateBody,
  INHERIT_PARENT_MODEL,
} from "@/backend/api/ephemeral-conversations";

export interface CreateEphemeralConversationOptions {
  model?: string;
  parentModelLimits?: ParentModelLimits;
  reasoningEffort?: string;
  systemPromptPreset?: string;
  systemPromptCustom?: string;
  memoryPromptMode?: MemoryPromptMode;
}

export async function buildEphemeralConversationCreateBody(
  options: CreateEphemeralConversationOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EphemeralConversationCreateBody> {
  const system = options.systemPromptCustom
    ? options.systemPromptCustom
    : await resolveAndBuildSystemPrompt(
        options.systemPromptPreset,
        options.memoryPromptMode ?? "standard",
      );
  const link = resolveEphemeralSubagentLink(env);
  if (options.model === INHERIT_PARENT_MODEL && link) {
    return { model: INHERIT_PARENT_MODEL, system, ...link };
  }
  await ensureModelCatalogLoaded();
  const request = await buildCreateAgentRequest({
    model: options.model,
    system,
    memoryPromptMode: "standard",
    enableMemfs: false,
    isSubagent: true,
    baseTools: [],
  });
  const presetSettings = options.model
    ? getModelUpdateArgs(options.model)
    : undefined;
  const limits = options.parentModelLimits
    ? resolveSameModelLimits(request.model, options.parentModelLimits)
    : subagentModelLimitsFromEnv(request.model, env);
  const local = getBackend().capabilities.localModelCatalog;
  const contextWindow =
    limits.contextWindowLimit ??
    (presetSettings?.context_window as number | undefined) ??
    (await getModelContextWindow(request.model));
  const effort = options.reasoningEffort ?? env[SUBAGENT_REASONING_EFFORT_ENV];
  let modelSettings =
    limits.maxOutputTokens === undefined
      ? presetSettings
      : {
          ...presetSettings,
          [local ? "max_tokens" : "max_output_tokens"]: limits.maxOutputTokens,
        };
  if (effort !== undefined) {
    const settings = { ...modelSettings };
    delete settings.reasoning_effort;
    modelSettings = mergeSubagentReasoningEffort(
      request.model,
      settings,
      effort,
      local,
    );
  }
  return {
    model: request.model,
    system: request.system ?? system,
    ...(modelSettings ? { model_settings: modelSettings } : {}),
    ...(contextWindow ? { context_window_limit: contextWindow } : {}),
    ...link,
  };
}

export function projectConversationState(conversation: {
  id: string;
  model?: string | null;
  system?: string | null;
  model_settings?: unknown;
  context_window_limit?: number | null;
}): AgentState {
  const model = conversation.model || undefined;
  return {
    id: conversation.id,
    name: "Ephemeral conversation",
    system: conversation.system ?? "",
    tools: [],
    memory: { blocks: [] },
    llm_config: {
      handle: model,
      model,
      context_window: conversation.context_window_limit ?? undefined,
      model_settings: conversation.model_settings ?? {},
    },
    model_settings: conversation.model_settings ?? {},
    message_buffer_autoclear: false,
  } as unknown as AgentState;
}

export async function createEphemeralConversation(
  options: CreateEphemeralConversationOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  agent: AgentState;
  conversationId: string;
  parentAgentId: string | null;
}> {
  const body = await buildEphemeralConversationCreateBody(options, env);
  const conversation = await createEphemeralConversationRequest(body);
  return {
    agent: projectConversationState({
      ...body,
      id: conversation.id,
      model:
        body.model === INHERIT_PARENT_MODEL ? conversation.model : body.model,
    }),
    conversationId: conversation.id,
    parentAgentId: body.parent_agent_id ?? null,
  };
}

export async function retrieveResumeState(
  agentId: string | null,
  conversationId: string,
  backend: Pick<
    Backend,
    "retrieveAgent" | "retrieveConversation"
  > = getBackend(),
): Promise<AgentState> {
  return agentId
    ? backend.retrieveAgent(agentId)
    : projectConversationState(
        await backend.retrieveConversation(conversationId),
      );
}

export async function createLocalEphemeralConversation(
  options: CreateEphemeralConversationOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ agent: AgentState; conversationId: string }> {
  const body = await buildEphemeralConversationCreateBody(options, env);
  const backend = getBackend();
  const internalAgent = await backend.createAgent({
    agent_type: "letta_v1_agent",
    name: "Ephemeral conversation",
    model: body.model,
    system: body.system,
    memory_blocks: [],
    tags: [],
    tools: [],
    include_base_tools: false,
    include_base_tool_rules: false,
    initial_message_sequence: [],
    parallel_tool_calls: true,
    hidden: true,
  });
  const conversation = await backend.createConversation({
    agent_id: internalAgent.id,
    model: body.model,
    ...(body.model_settings ? { model_settings: body.model_settings } : {}),
    ...(body.context_window_limit
      ? { context_window_limit: body.context_window_limit }
      : {}),
  });

  return {
    agent: internalAgent,
    conversationId: conversation.id,
  };
}
