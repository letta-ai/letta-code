import {
  actingUserRequestOptions,
  resolveActingUserId,
} from "@/agent/acting-user";
import {
  applySubagentReasoningEffort,
  SUBAGENT_REASONING_EFFORT_ENV,
} from "@/agent/subagents/reasoning-effort";
import { createSubagentConversation } from "@/agent/subagents/subagent-conversation";
import type { Backend } from "@/backend";
import { debugLog } from "@/utils/debug";

type HeadlessStartupBackend = Pick<
  Backend,
  "retrieveAgent" | "retrieveConversation" | "createConversation"
>;

function mergeRequestOptions<T>(
  options: T | undefined,
  actingUserOptions: ReturnType<typeof actingUserRequestOptions>,
): T | undefined {
  if (!actingUserOptions) return options;
  return { ...options, ...actingUserOptions } as T;
}

export function createStartupBackend(
  backend: HeadlessStartupBackend,
  usesRemoteComputer: boolean,
  actingUserId = resolveActingUserId(),
): HeadlessStartupBackend {
  const requestOptions = usesRemoteComputer
    ? actingUserRequestOptions(actingUserId)
    : undefined;

  return {
    retrieveAgent: (agentId, options) =>
      backend.retrieveAgent(
        agentId,
        mergeRequestOptions(options, requestOptions),
      ),
    retrieveConversation: (conversationId, options) =>
      backend.retrieveConversation(
        conversationId,
        mergeRequestOptions(options, requestOptions),
      ),
    createConversation: (body, options) =>
      backend.createConversation(
        body,
        mergeRequestOptions(options, requestOptions),
      ),
  };
}

export async function openHeadlessConversation(options: {
  backend: Backend;
  startupBackend: HeadlessStartupBackend;
  agentId: string;
  ephemeralConversationId?: string | null;
  specifiedConversationId?: string | null;
  forceNewConversation: boolean;
  hideNewConversation: boolean;
  conversationModel?: Partial<Parameters<Backend["createConversation"]>[0]>;
  isSubagent: boolean;
}): Promise<{ id: string; reason: "new" | "resume" | "startup" }> {
  const { backend, startupBackend, agentId } = options;
  let id: string;
  let reason: "new" | "resume" | "startup";
  if (options.ephemeralConversationId) {
    id = options.ephemeralConversationId;
    reason = "new";
  } else if (options.specifiedConversationId) {
    id = options.specifiedConversationId;
    reason = "resume";
    if (id !== "default") {
      debugLog("conversations", `retrieve(${id}) [headless --conv validate]`);
      try {
        await startupBackend.retrieveConversation(id);
      } catch {
        throw new Error(`Error: Conversation ${id} not found`);
      }
    }
  } else if (options.isSubagent && !options.forceNewConversation) {
    id = await createSubagentConversation(
      backend.capabilities.environmentRouting,
      process.env.LETTA_PARENT_CONVERSATION_ID,
      agentId,
      startupBackend.createConversation,
    );
    reason = "startup";
  } else {
    const conversation = await startupBackend.createConversation({
      agent_id: agentId,
      ...(!backend.capabilities.localModelCatalog && { model: "inherit" }),
      ...options.conversationModel,
      ...(options.forceNewConversation &&
        options.hideNewConversation && { hidden: true }),
    });
    id = conversation.id;
    reason = "new";
  }
  if (options.isSubagent && !options.ephemeralConversationId)
    await applySubagentReasoningEffort(
      backend,
      agentId,
      id,
      process.env[SUBAGENT_REASONING_EFFORT_ENV],
    );
  return { id, reason };
}
