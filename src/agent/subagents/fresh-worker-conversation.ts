import { buildEphemeralConversationCreateBody } from "@/agent/ephemeral-conversation";
import { getModelUpdateArgs, resolveModel } from "@/agent/model";
import type { Backend } from "@/backend";
import {
  createEphemeralConversation,
  INHERIT_PARENT_MODEL,
} from "@/backend/api/ephemeral-conversations";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import {
  DISPATCH_CONVERSATION_TAG,
  DISPATCH_WORKER_ENV,
} from "@/utils/subagent-launch-marker";
import { SUBAGENT_REASONING_EFFORT_ENV } from "./reasoning-effort";
import {
  type ParentModelLimits,
  resolveSameModelLimits,
} from "./subagent-model";

export function applyWorkerChildEnv(
  env: NodeJS.ProcessEnv,
  config: { dispatchWorker?: boolean; detachedWorker?: boolean },
  reasoningEffort: string | undefined,
): void {
  if (config.dispatchWorker) env[DISPATCH_WORKER_ENV] = "1";
  else delete env[DISPATCH_WORKER_ENV];
  if (config.detachedWorker) {
    delete env.MEMORY_DIR;
    delete env.LETTA_MEMORY_DIR;
  }
  delete env[SUBAGENT_REASONING_EFFORT_ENV];
  if (reasoningEffort !== undefined && !config.detachedWorker)
    env[SUBAGENT_REASONING_EFFORT_ENV] = reasoningEffort;
}

export function buildDispatchPrompt(
  prompt: string,
  type: string,
  systemPrompt: string | undefined,
): string {
  if (type === "general-purpose" || !systemPrompt) return prompt;
  return `${SYSTEM_REMINDER_OPEN}
${systemPrompt}
${SYSTEM_REMINDER_CLOSE}

${prompt}`;
}

export async function createDispatchConversation(
  backend: Pick<Backend, "createConversation">,
  parentAgentId: string,
  model: string | null,
  signal?: AbortSignal,
  parentModelLimits?: ParentModelLimits,
  local = false,
): Promise<string> {
  signal?.throwIfAborted();
  const resolvedModel = model ? (resolveModel(model) ?? model) : undefined;
  const { contextWindowLimit, maxOutputTokens } = resolvedModel
    ? resolveSameModelLimits(resolvedModel, parentModelLimits)
    : {};
  const modelSettings = model ? getModelUpdateArgs(model) : undefined;
  const body = {
    agent_id: parentAgentId,
    hidden: true,
    tags: [DISPATCH_CONVERSATION_TAG],
    ...(resolvedModel && {
      model: resolvedModel,
      model_settings:
        maxOutputTokens === undefined
          ? modelSettings
          : {
              ...modelSettings,
              [local ? "max_tokens" : "max_output_tokens"]: maxOutputTokens,
            },
    }),
    ...(contextWindowLimit === undefined
      ? {}
      : { context_window_limit: contextWindowLimit }),
  };
  const conversation = await backend.createConversation(body, { signal });
  signal?.throwIfAborted();
  if (
    conversation.agent_id !== parentAgentId ||
    Reflect.get(conversation, "hidden") === false
  )
    throw new Error("Expected a hidden conversation on the parent agent");
  return conversation.id;
}

export async function createDetachedWorkerConversation(
  backend: Pick<Backend, "createEphemeralConversation">,
  options: {
    parentAgentId: string;
    type: string;
    model: string | null;
    reasoningEffort?: string;
    parentModelLimits?: ParentModelLimits;
    systemPromptOverride?: string;
    signal?: AbortSignal;
    actingUserId?: string | null;
  },
  createApiConversation = createEphemeralConversation,
): Promise<string> {
  const { signal, actingUserId } = options;
  signal?.throwIfAborted();
  const settings = await buildEphemeralConversationCreateBody(
    {
      model: options.model ?? undefined,
      reasoningEffort: options.reasoningEffort,
      parentModelLimits: options.parentModelLimits,
      systemPromptPreset: options.type,
      systemPromptCustom: options.systemPromptOverride,
    },
    {},
  );
  const body = {
    ...settings,
    parent_agent_id: options.parentAgentId,
    is_subagent: true,
    hidden: true,
  };
  signal?.throwIfAborted();
  const conversation = backend.createEphemeralConversation
    ? await backend.createEphemeralConversation(body)
    : await createApiConversation(body, { signal, actingUserId });
  signal?.throwIfAborted();
  if (conversation.agent_id !== null)
    throw new Error("Expected a detached worker conversation");
  return conversation.id;
}

export async function createFreshWorkerConversation(
  backend: Backend,
  options: Omit<
    Parameters<typeof createDetachedWorkerConversation>[1],
    "parentAgentId"
  > & {
    parentAgentId?: string;
    dispatch?: boolean;
    dispatchAgentId?: string;
  },
): Promise<{ conversationId: string; agentId?: string }> {
  const { parentAgentId, dispatch, dispatchAgentId, model, signal } = options;
  if (!parentAgentId)
    throw new Error("A worker conversation requires a parent agent");
  if (dispatch) {
    const agentId = dispatchAgentId ?? parentAgentId;
    const conversationId = await createDispatchConversation(
      backend,
      agentId,
      model === INHERIT_PARENT_MODEL ? null : model,
      signal,
      options.parentModelLimits,
      backend.capabilities.localModelCatalog,
    );
    return { conversationId, agentId };
  }
  const conversationId = await createDetachedWorkerConversation(backend, {
    ...options,
    parentAgentId,
  });
  return { conversationId };
}
