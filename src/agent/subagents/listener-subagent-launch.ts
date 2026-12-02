import { createAgent } from "@/agent/create";
import { prepareResumedAgentModel } from "@/agent/resumed-agent-model";
import { resolveSkillSourcesSelection } from "@/agent/skill-sources";
import type { Backend } from "@/backend";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import type { createHeadlessEphemeralConversation } from "@/headless-ephemeral-startup";
import { launchListenerConversation } from "@/headless-listener-launch";
import { buildHeadlessSenderReminder } from "@/headless-message-sender";
import { parseCliToolList } from "@/permissions/cli";
import { cliPermissions } from "@/permissions/cli-permissions-instance";
import { sessionPermissions } from "@/permissions/session";
import { getRuntimeContext, runWithRuntimeContext } from "@/runtime-context";
import { subagentExecutionSettings } from "@/runtime-execution-settings";
import { agentFileContent, validateAgentFiles } from "@/tools/impl/agent-files";
import { SUBAGENT_NAME_ENV } from "@/utils/subagent-launch-marker";
import type { SubagentSandboxProfile } from ".";
import {
  applySubagentReasoningEffort,
  SUBAGENT_REASONING_EFFORT_ENV,
} from "./reasoning-effort";
import {
  createSubagentConversation,
  NO_BASE_TOOL_SUBAGENT_TYPES,
} from "./subagent-conversation";
import { shouldLaunchThroughListener } from "./subagent-launcher";

export async function launchSameComputerListenerSubagent(
  options: {
    backend: Pick<
      Backend,
      | "capabilities"
      | "retrieveAgent"
      | "retrieveConversation"
      | "createConversation"
      | "retrieveRun"
      | "updateAgent"
      | "updateConversation"
    >;
    connectionId?: string;
    environment?: string;
    launchProfile?: string;
    sandbox?: SubagentSandboxProfile;
    ephemeral: boolean;
    preparedDetached?: boolean;
    fork: boolean;
    existingAgentId?: string;
    existingConversationId?: string;
    type: string;
    model: string | null;
    systemPromptOverride?: string;
    parentAgentId?: string;
    parentConversationId?: string;
    allowedTools: string[] | "all";
    extraTools: string[];
    skills: string[];
    maxTurns?: number;
    cwd: string;
    env: NodeJS.ProcessEnv;
    prompt: string;
    filePaths?: string[];
    clientMessageId?: string;
    signal?: AbortSignal;
  },
  launch = launchListenerConversation,
  create = createAgent,
  createEphemeral?: typeof createHeadlessEphemeralConversation,
): Promise<EnqueueReceipt | null> {
  const { backend, connectionId } = options;
  if (
    options.environment ||
    !connectionId?.startsWith("conn-") ||
    !shouldLaunchThroughListener({
      cloudBackend: backend.capabilities.environmentRouting,
      launchProfile: options.launchProfile,
      sandbox: options.sandbox,
      connectionId,
      ephemeral: options.ephemeral,
    })
  ) {
    return null;
  }
  const actingUserId = options.env.LETTA_ACTING_USER_ID;
  return runWithRuntimeContext(
    {
      ...getRuntimeContext(),
      actingUserId,
      suppressActingUserFallback: !actingUserId,
    },
    async () => {
      options.signal?.throwIfAborted();
      const {
        clearHeadlessClientToolRules,
        createHeadlessEphemeralConversation,
        retrieveHeadlessConversation,
      } = await import("@/headless-ephemeral-startup");
      const { existingAgentId, existingConversationId, model, env, type } =
        options;
      const fresh = !existingAgentId && !existingConversationId;
      let agentId: string | null;
      let parentAgentId: string | undefined;
      let conversationId: string;
      if (options.ephemeral) {
        if (!fresh || !env.LETTA_PARENT_AGENT_ID?.trim()) return null;
        const child = await (
          createEphemeral ?? createHeadlessEphemeralConversation
        )({
          backendMode: "api",
          model: model ?? undefined,
          personality: undefined,
          systemPromptPreset: type,
          systemPromptCustom: options.systemPromptOverride,
          env,
        });
        agentId = null;
        conversationId = child.conversationId;
        parentAgentId = child.parentAgentId ?? undefined;
      } else if (
        existingConversationId &&
        existingConversationId !== "default"
      ) {
        const target = await retrieveHeadlessConversation(
          backend,
          existingConversationId,
        );
        if (target.detached) {
          if (!options.preparedDetached) return null;
          agentId = null;
          parentAgentId = target.parentAgentId ?? options.parentAgentId;
        } else {
          if (options.preparedDetached)
            throw new Error("Expected a detached worker conversation");
          const { agent } = await prepareResumedAgentModel({
            agent: target.agent,
            createsConversation: false,
            localModelCatalog: backend.capabilities.localModelCatalog,
          });
          clearHeadlessClientToolRules(agent);
          agentId = agent.id;
        }
        conversationId = existingConversationId;
      } else if (existingAgentId) {
        const { agent, conversationModel } = await prepareResumedAgentModel({
          agent: await backend.retrieveAgent(existingAgentId, {
            include: ["agent.tools", "agent.tags"],
          }),
          createsConversation: !existingConversationId,
          localModelCatalog: backend.capabilities.localModelCatalog,
        });
        clearHeadlessClientToolRules(agent);
        agentId = agent.id;
        if (existingConversationId === "default") {
          conversationId = "default";
        } else {
          conversationId = (
            await backend.createConversation({
              agent_id: agentId,
              ...conversationModel,
            })
          ).id;
        }
      } else if (fresh) {
        const { agent } = await create({
          isSubagent: true,
          subagentEnv: env,
          name: env[SUBAGENT_NAME_ENV],
          model: model ?? undefined,
          systemPromptPreset: type,
          systemPromptCustom: options.systemPromptOverride,
          tags: [
            `type:${type}`,
            ...(options.parentAgentId
              ? [`parent:${options.parentAgentId}`]
              : []),
          ],
          baseTools: NO_BASE_TOOL_SUBAGENT_TYPES.has(type) ? [] : undefined,
        });
        agentId = agent.id;
        conversationId = await createSubagentConversation(
          backend.capabilities.environmentRouting,
          options.parentConversationId,
          agentId,
          (body) => backend.createConversation(body),
          env,
        );
      } else {
        return null;
      }

      options.signal?.throwIfAborted();
      if (!options.ephemeral && !options.preparedDetached) {
        await applySubagentReasoningEffort(
          backend,
          agentId,
          conversationId,
          env[SUBAGENT_REASONING_EFFORT_ENV],
        );
      }
      const narrowedTools =
        options.allowedTools === "all" ? [] : options.allowedTools;
      const allowedTools = new Set([
        ...cliPermissions.getAllowedTools(),
        ...(sessionPermissions.getRules().allow ?? []),
        ...narrowedTools,
      ]);
      const result = await launch({
        backend,
        connectionId,
        parentAgentId,
        scope: {
          agent_id: agentId,
          conversation_id: conversationId,
          acting_user_id: actingUserId,
        },
        cwd: options.cwd,
        mode: "unrestricted",
        settings: {
          ...(narrowedTools.length > 0 &&
            !options.fork && {
              tools: [...new Set([...narrowedTools, ...options.extraTools])],
            }),
          allowed_tools: parseCliToolList([...allowedTools].join(",")),
          disallowed_tools: cliPermissions.getDisallowedTools(),
          disable_memory_guard: false,
          max_turns:
            options.maxTurns && options.maxTurns > 0
              ? options.maxTurns
              : undefined,
          preload_skills: options.skills,
          ...subagentExecutionSettings(env),
          ...(options.fork &&
            narrowedTools.length > 0 && {
              runtime_allowed_tools: narrowedTools,
            }),
          transcript_path: env.TRANSCRIPT_PATH,
          memory_directory: env.MEMORY_DIR ?? env.LETTA_MEMORY_DIR,
        },
        skillSources: resolveSkillSourcesSelection({
          noSkills: fresh && (type === "reflection" || type === "memory"),
        }),
        content: await agentFileContent(
          [buildHeadlessSenderReminder(true, undefined, env), options.prompt]
            .filter(Boolean)
            .map((text) => ({ type: "text" as const, text })),
          await validateAgentFiles(options.filePaths),
        ),
        signal: options.signal,
        clientMessageId: options.clientMessageId,
        noWait: true,
        handleProcessSignals: false,
      });
      if (result.status !== "queued") {
        throw new Error("Expected a listener enqueue receipt");
      }
      return result.receipt;
    },
  );
}
