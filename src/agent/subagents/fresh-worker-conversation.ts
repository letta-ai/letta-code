import { buildEphemeralConversationCreateBody } from "@/agent/ephemeral-conversation";
import { getModelUpdateArgs, resolveModel } from "@/agent/model";
import type { Backend } from "@/backend";
import { createEphemeralConversation } from "@/backend/api/ephemeral-conversations";

import { DISPATCH_CONVERSATION_TAG } from "@/utils/subagent-launch-marker";

export async function createDispatchConversation(
  backend: Pick<Backend, "createConversation">,
  parentAgentId: string,
  model: string | null,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const body = {
    agent_id: parentAgentId,
    hidden: true,
    tags: [DISPATCH_CONVERSATION_TAG],
    ...(model && {
      model: resolveModel(model) ?? model,
      model_settings: getModelUpdateArgs(model),
    }),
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
      model,
      signal,
    );
    return { conversationId, agentId };
  }
  const conversationId = await createDetachedWorkerConversation(backend, {
    ...options,
    parentAgentId,
  });
  return { conversationId };
}
