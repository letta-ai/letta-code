import type {
  AgentState,
  MessageCreate,
} from "@letta-ai/letta-client/resources/agents/agents";
import type { ApprovalCreate } from "@letta-ai/letta-client/resources/agents/messages";
import { buildClientSkillsPayload } from "@/agent/client-skills";
import {
  setConversationId,
  setCurrentAgentId,
  setCurrentAgentName,
} from "@/agent/context";
import { getActiveMemoryDirectory } from "@/agent/memory-runtime";
import { loadPreloadedSkills } from "@/agent/preloaded-skills";
import { INTERRUPT_RECOVERY_ALERT } from "@/agent/prompt-assets";
import { lookupDetachedConversationParent } from "@/agent/subagents/ephemeral-subagent";
import { getBackend } from "@/backend";
import type { Line } from "@/cli/helpers/accumulator";
import { experimentManager } from "@/experiments/manager";
import { syncConversationReminderState } from "@/reminders/delivered-reminders";
import {
  buildSharedReminderParts,
  prependReminderPartsToContent,
} from "@/reminders/engine";
import { buildListenReminderContext } from "@/reminders/listen-context";
import { runWithRuntimeContext } from "@/runtime-context";
import { trackBoundaryError } from "@/telemetry/error-reporting";
import { replaceClientPreferences } from "@/tools/client-preferences";
import { getExecutionContextById } from "@/tools/manager";
import { prepareToolExecutionContextForScope } from "@/tools/toolset";
import { debugWarn, isDebugEnabled } from "@/utils/debug";
import { linkSecretsVault } from "@/utils/secrets-store";
import { detectShellContext } from "@/utils/shell-context";
import { linkVariablesVault } from "@/utils/variables-store";
import { listConversationMessagePage } from "@/websocket/listener/commands/agents-conversations";
import { publishChannelRuntimeToolsForTurn } from "./channel-runtime-tools";
import { resolveTurnExecutionConnectionId } from "./connection";
import {
  captureNotificationWait,
  recordRuntimeSubmittingConnection,
  resolveRuntimeToolContextOptions,
  resolveRuntimeToolScope,
} from "./external-tools";
import { getInboundImageFailureModes } from "./image-policy";
import { consumeInterruptQueue } from "./interrupts";
import { getEffectiveMcpOriginatorId } from "./mcp-originator-scope";
import {
  createListenerAgentModContext,
  createListenerModEvents,
  ensureListenerModAdapter,
  ensureListenerModAdaptersForAgent,
} from "./mod-adapter";
import type { ConversationPermissionModeState } from "./permission-mode";
import { retryApprovalRecoveryRead } from "./recovery-read";
import { hasInterruptedCacheForScope, markLocalTurnScope } from "./runtime";
import { ensureSecretsHydratedForAgent } from "./secrets-sync";
import { inputRequestId, ListenerTurnTiming } from "./timing";
import { emitListenerTurnStart } from "./turn-events";
import {
  createTurnInputState,
  ensureTurnInputMessageOtids,
  type TurnInputState,
} from "./turn-input-state";
import type { TurnLease } from "./turn-lifecycle";
import {
  buildInboundUserTranscriptLines,
  trackListenerUserInput,
} from "./turn-transcript";
import type {
  ConversationRuntime,
  IncomingMessage,
  StartListenerOptions,
} from "./types";
import { ensureListenerWarmStateForTurn } from "./warmup";

type PreparedToolContext = Awaited<
  ReturnType<typeof prepareToolExecutionContextForScope>
>;

export type ListenerTurnSetupResult =
  | { kind: "interrupted" }
  | { kind: "cancelled"; reason: string }
  | {
      kind: "ready";
      onPreparationStart: (otid?: string | null) => void;
      getCachedAgent: () => AgentState | null;
      turnInput: TurnInputState;
      inboundUserTranscriptLines: Line[];
      pendingNormalizationInterruptedToolCallIds: string[];
      preparedToolContext: PreparedToolContext;
      overrideModel?: string;
    };

export async function prepareListenerTurn(params: {
  msg: IncomingMessage;
  runtime: ConversationRuntime;
  agentId: string | null;
  requestedConversationId?: string;
  conversationId: string;
  workingDirectory: string;
  permissionModeState: ConversationPermissionModeState;
  turnLease: TurnLease;
  onStatusChange?: StartListenerOptions["onStatusChange"];
  connectionId?: string;
  resolveClientMessageIds?: () => string[];
}): Promise<ListenerTurnSetupResult> {
  const {
    msg,
    runtime,
    agentId,
    requestedConversationId,
    conversationId,
    workingDirectory,
    permissionModeState,
    turnLease,
    onStatusChange,
    connectionId,
    resolveClientMessageIds,
  } = params;
  const isInterrupted = () =>
    turnLease.signal.aborted || !runtime.turnLifecycle.isCurrent(turnLease);

  const timing = new ListenerTurnTiming(msg.receivedAt);
  const cronOccurrences = runtime.listener.cronOccurrences;
  if (msg.cronOccurrenceIds && cronOccurrences) {
    await cronOccurrences.started(msg.cronOccurrenceIds, {
      message: msg,
      runtime,
      lease: turnLease,
    });
    if (isInterrupted()) {
      await cronOccurrences.interruptStarted(msg.cronOccurrenceIds);
      return { kind: "interrupted" };
    }
  }
  const warmupStartedAt = performance.now();
  let listenAgentMetadata = await ensureListenerWarmStateForTurn(
    runtime.listener,
    { agentId, conversationId },
    timing,
  );
  timing.warmupMs = Math.round(performance.now() - warmupStartedAt);
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }

  markLocalTurnScope(runtime);
  setCurrentAgentId(agentId);
  setCurrentAgentName(listenAgentMetadata?.name ?? null);
  setConversationId(conversationId);

  if (isDebugEnabled()) {
    console.log(
      `[Listen] Handling message: agentId=${agentId}, requestedConversationId=${requestedConversationId}, conversationId=${conversationId}`,
    );
  }
  if (connectionId) {
    onStatusChange?.("processing", connectionId);
  }

  const hasAttributedUserMessage = msg.messages.some(
    (message) =>
      "role" in message &&
      message.role === "user" &&
      message.attribution?.acting_user_id,
  );
  if (!msg.actingUserId && hasAttributedUserMessage) {
    console.warn("[Listen] Attributed input is missing acting user identity", {
      agentId,
      conversationId,
    });
  }
  trackListenerUserInput(
    msg.messages,
    "unknown",
    msg.actingUserId,
    msg.suppressActingUserFallback,
  );

  const messagesToSend: Array<
    MessageCreate | (ApprovalCreate & { role?: never })
  > = [];
  let queuedInterruptedToolCallIds: string[] = [];
  const wasInterrupted = hasInterruptedCacheForScope(runtime.listener, {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  const consumed = consumeInterruptQueue(runtime, agentId, conversationId);
  if (consumed) {
    messagesToSend.push(consumed.approvalMessage);
    queuedInterruptedToolCallIds = consumed.interruptedToolCallIds;
  }
  if (wasInterrupted) {
    messagesToSend.push({
      role: "user",
      content: INTERRUPT_RECOVERY_ALERT,
      otid: crypto.randomUUID(),
    });
  }
  messagesToSend.push(...ensureTurnInputMessageOtids(msg.messages));

  let inboundUserTranscriptLines =
    buildInboundUserTranscriptLines(messagesToSend);
  const firstMessage = msg.messages[0];
  const isApprovalMessage =
    firstMessage &&
    "type" in firstMessage &&
    firstMessage.type === "approval" &&
    "approvals" in firstMessage;
  if (runtime.reminderState.reminderDelivery === "pending") {
    runtime.reminderState.reminderDelivery = "lost";
  }
  let cachedAgent: AgentState | null = null;
  let cachedConversation:
    | Awaited<ReturnType<ReturnType<typeof getBackend>["retrieveConversation"]>>
    | undefined;
  try {
    if (conversationId !== "default") {
      cachedConversation = await retryApprovalRecoveryRead(
        () =>
          getBackend().retrieveConversation(conversationId, {
            query: { include_context_message_ids: true },
          }),
        () => {
          if (isInterrupted()) throw new Error("Cancelled by user");
        },
        turnLease.signal,
      );
      if (isInterrupted()) return { kind: "interrupted" };
      await syncConversationReminderState(
        runtime.reminderState,
        getBackend(),
        runtime.key,
        cachedConversation.in_context_message_ids,
      );
    }
  } catch (error) {
    debugWarn("listen", "Failed to refresh conversation context", error);
  }

  if (!isApprovalMessage && agentId) {
    let remindersStartedAt: number | undefined;
    try {
      try {
        cachedAgent = (await getBackend().retrieveAgent(agentId, {
          include: ["agent.tags"],
        })) as AgentState;
        if (isInterrupted()) return { kind: "interrupted" };
        if (conversationId === "default") {
          await syncConversationReminderState(
            runtime.reminderState,
            getBackend(),
            runtime.key,
            cachedAgent.message_ids,
          );
        }
        const {
          ensureLettaCodeOriginTag,
          getMemoryPromptModeForAgent,
          scheduleManagedSystemPromptUpdate,
        } = await import("@/agent/system-prompt-versioning");
        cachedAgent = await ensureLettaCodeOriginTag(cachedAgent);
        scheduleManagedSystemPromptUpdate({
          agent: cachedAgent,
          memoryMode: getMemoryPromptModeForAgent(cachedAgent.id),
          onUpdated: (updatedAgent) => {
            cachedAgent = updatedAgent;
          },
        });
      } catch (error) {
        debugWarn(
          "listen",
          `Failed to ensure Letta Code agent metadata for ${agentId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (isInterrupted()) {
        return { kind: "interrupted" };
      }

      if (!runtime.reminderState.hasSentAgentInfo && cachedAgent) {
        listenAgentMetadata = {
          name: cachedAgent.name ?? null,
          description: cachedAgent.description ?? null,
          lastRunAt:
            (cachedAgent as { last_run_completion?: string | null })
              .last_run_completion ?? null,
        };
      }
      setCurrentAgentName(
        listenAgentMetadata?.name ?? cachedAgent?.name ?? null,
      );
      const firstUser = messagesToSend.find(
        (message): message is MessageCreate => message.role === "user",
      );
      if (
        firstUser &&
        !runtime.reminderState.hasSentConversationBootstrap &&
        experimentManager.isEnabled("desktop_conversation_bootstrap")
      ) {
        const page = await listConversationMessagePage(
          getBackend(),
          conversationId,
          { agent_id: agentId, limit: 1 },
        );
        if (isInterrupted()) return { kind: "interrupted" };
        runtime.reminderState.pendingConversationBootstrap =
          !page.messages.length;
        runtime.reminderState.hasSentConversationBootstrap =
          !!page.messages.length;
      }
      remindersStartedAt = performance.now();
      const { parts: reminderParts } = await runWithRuntimeContext(
        { executionSettings: runtime.executionSettings },
        () =>
          buildSharedReminderParts({
            ...buildListenReminderContext({
              agentId,
              conversationId,
              agentName: listenAgentMetadata?.name ?? null,
              agentDescription: listenAgentMetadata?.description ?? null,
              agentLastRunAt: listenAgentMetadata?.lastRunAt ?? null,
              state: runtime.reminderState,
              workingDirectory,
              shellContext: detectShellContext(),
            }),
            conversationBootstrapContent: firstUser?.content,
          }),
      );
      if (
        reminderParts.length > 0 &&
        runtime.reminderState.reminderDelivery === "delivered"
      ) {
        runtime.reminderState.reminderDelivery = "pending";
      }
      if (isInterrupted()) {
        return { kind: "interrupted" };
      }

      if (firstUser && reminderParts.length > 0) {
        firstUser.content = prependReminderPartsToContent(
          firstUser.content,
          reminderParts,
        );
      }
    } catch (error) {
      trackBoundaryError({
        errorType: "listener_reminder_build_failed",
        error,
        context: "listener_turn_reminders",
      });
      if (isDebugEnabled()) {
        console.error("[Listen] Failed to build reminder parts:", error);
      }
    } finally {
      if (remindersStartedAt !== undefined) {
        timing.remindersAndMcpMs = Math.round(
          performance.now() - remindersStartedAt,
        );
      }
    }
  }
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }

  const hasUserMessage = messagesToSend.some(
    (message) => message.role === "user",
  );
  const turnStartEmission =
    hasUserMessage && agentId
      ? await emitListenerTurnStart({
          agentId,
          conversationId,
          input: messagesToSend,
          runtime: runtime.listener,
          workingDirectory,
          permissionMode: permissionModeState.mode,
          cachedAgent,
        })
      : ({ cancelled: false, handlerCount: 0, input: messagesToSend } as const);
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }
  if (turnStartEmission.cancelled) {
    return { kind: "cancelled", reason: turnStartEmission.reason };
  }

  let overrideModel: string | undefined;
  if (turnStartEmission.handlerCount > 0) {
    try {
      const conversation = await getBackend().retrieveConversation(
        conversationId,
        {
          query: { include_context_message_ids: false },
        },
      );
      if (isInterrupted()) return { kind: "interrupted" };
      cachedConversation = conversation;
      overrideModel = conversation.model ?? undefined;
    } catch {}
  }

  const currentInput = ensureTurnInputMessageOtids(turnStartEmission.input);
  let turnInput = createTurnInputState(
    currentInput,
    getInboundImageFailureModes({
      imageFailureMode: msg.imageFailureMode,
      messages: currentInput,
    }),
  );
  if (currentInput !== messagesToSend) {
    inboundUserTranscriptLines = buildInboundUserTranscriptLines(currentInput);
  }
  const modAdapters = agentId
    ? await ensureListenerModAdaptersForAgent(runtime.listener, agentId)
    : [ensureListenerModAdapter(runtime.listener)];
  runtime.transientChannelRuntimeTools =
    agentId && !turnLease.inlineExternalTools
      ? await publishChannelRuntimeToolsForTurn(runtime.listener, {
          agent_id: agentId,
          conversation_id: conversationId,
        })
      : false;
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }
  const executionConnectionId = resolveTurnExecutionConnectionId(
    runtime.listener,
    { agent_id: agentId, conversation_id: conversationId },
    connectionId,
  );
  const listenerOptions = executionConnectionId
    ? runtime.listener.connections.get(executionConnectionId)?.options
    : runtime.listener.connections.values().next().value?.options;
  const environmentDeviceId = listenerOptions?.deviceId;
  if (msg.clientPreferences !== undefined)
    replaceClientPreferences(agentId, conversationId, msg.clientPreferences);
  let executionSettings = runtime.executionSettings;
  if (
    agentId === null &&
    cachedConversation &&
    executionSettings?.disable_memory_guard &&
    executionSettings.memory_directory === undefined &&
    getBackend().capabilities.localMemfs
  ) {
    const workerParent = Reflect.get(cachedConversation, "parent_agent_id");
    if (
      Reflect.get(cachedConversation, "is_subagent") === true &&
      typeof workerParent === "string" &&
      /^agent-local-[a-z0-9_-]+$/i.test(workerParent)
    ) {
      executionSettings = {
        ...executionSettings,
        memory_directory: getActiveMemoryDirectory(workerParent),
      };
    }
  }
  const parentAgentId =
    agentId === null && executionSettings?.agent_role === "subagent"
      ? await lookupDetachedConversationParent(conversationId, getBackend())
      : undefined;
  if (isInterrupted()) return { kind: "interrupted" };
  const runtimeScope = { agent_id: agentId, conversation_id: conversationId };
  const toolRuntimeScope = resolveRuntimeToolScope(
    runtime.listener,
    runtimeScope,
    turnLease.inlineExternalTools ? undefined : parentAgentId,
  );
  if (connectionId && !turnLease.inlineExternalTools) {
    recordRuntimeSubmittingConnection(
      runtime.listener,
      toolRuntimeScope,
      connectionId,
    );
  }
  if (parentAgentId) {
    linkSecretsVault(conversationId, parentAgentId);
    linkVariablesVault(conversationId, parentAgentId);
    await ensureSecretsHydratedForAgent(runtime.listener, parentAgentId, {
      backgroundIfCached: true,
    });
    if (isInterrupted()) return { kind: "interrupted" };
  }
  const toolContextStartedAt = performance.now();
  const preparedToolContext = await prepareToolExecutionContextForScope({
    readScopeState: (read) =>
      retryApprovalRecoveryRead(
        read,
        () => {
          if (isInterrupted()) throw new Error("Cancelled by user");
        },
        turnLease.signal,
      ),
    connectionId: executionConnectionId,
    environmentDeviceId,
    agentId,
    conversationId,
    actingUserId: msg.actingUserId,
    suppressActingUserFallback: msg.suppressActingUserFallback,
    mcpOriginatorSuperRunId: getEffectiveMcpOriginatorId(msg),
    resolveClientMessageIds,
    turnStartedAt: msg.receivedAt,
    ...resolveRuntimeToolContextOptions(
      runtime.listener,
      toolRuntimeScope,
      turnLease,
      connectionId,
    ),
    workingDirectory,
    permissionModeState,
    skillsDirectory: listenerOptions?.skillsDirectory,
    skillSources: runtime.skillSources,
    bundledSkills: runtime.bundledSkills,
    workspaceSandbox: runtime.workspaceSandbox,
    executionSettings:
      parentAgentId && executionSettings
        ? { ...executionSettings, parent_agent_id: parentAgentId }
        : executionSettings,
    cachedAgent,
    cachedConversation,
    ...(agentId ? { modContext: createListenerAgentModContext(agentId) } : {}),
    modAdapters,
    shouldEnqueueBackground: captureNotificationWait(
      runtime.listener,
      runtimeScope,
    ),
    modEvents: createListenerModEvents(modAdapters),
  });
  timing.toolContextMs = Math.round(performance.now() - toolContextStartedAt);
  runtime.turnLifecycle.ownToolExecutionContext(
    turnLease,
    preparedToolContext.preparedToolContext.contextId,
  );
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }

  if (parentAgentId) {
    const context = getExecutionContextById(
      preparedToolContext.preparedToolContext.contextId,
    );
    if (context) context.runtimeContext.agentId = conversationId;
  }

  const availableSkills = (
    await buildClientSkillsPayload({
      agentId: agentId ?? parentAgentId,
      workingDirectory,
      skillsDirectory: listenerOptions?.skillsDirectory,
      skillSources: runtime.skillSources,
      bundledSkills: runtime.bundledSkills,
      cloudSkillRepositories:
        runtime.executionSettings?.cloud_skill_repositories,
    })
  ).availableSkills;
  if (isInterrupted()) {
    return { kind: "interrupted" };
  }

  runtime.currentToolset = preparedToolContext.toolset;
  runtime.currentToolsetPreference = preparedToolContext.toolsetPreference;
  runtime.currentLoadedTools =
    preparedToolContext.preparedToolContext.loadedToolNames;
  runtime.currentAvailableSkills = availableSkills;
  const { content: preloaded } = await loadPreloadedSkills(
    runtime.executionSettings?.preload_skills ?? [],
    {
      agentId: agentId ?? parentAgentId,
      workingDirectory,
      skillsDirectory: listenerOptions?.skillsDirectory,
      skillSources: runtime.skillSources,
      bundledSkills: runtime.bundledSkills,
      cloudSkillRepositories:
        runtime.executionSettings?.cloud_skill_repositories,
    },
  );
  if (isInterrupted()) return { kind: "interrupted" };
  if (preloaded) {
    const index = turnInput.messages.findLastIndex(
      (message) => "role" in message && message.role === "user",
    );
    turnInput = {
      ...turnInput,
      messages: turnInput.messages.map((message, i) =>
        i === index && "content" in message
          ? {
              ...message,
              content: [
                { type: "text" as const, text: preloaded },
                ...(typeof message.content === "string"
                  ? [{ type: "text" as const, text: message.content }]
                  : message.content),
              ],
            }
          : message,
      ),
    };
    inboundUserTranscriptLines = buildInboundUserTranscriptLines(
      turnInput.messages,
    );
  }
  return {
    kind: "ready",
    onPreparationStart: timing.finishSetup(
      listenerOptions?.onLog,
      conversationId,
      msg[inputRequestId],
    ),
    getCachedAgent: () => cachedAgent,
    turnInput,
    inboundUserTranscriptLines,
    pendingNormalizationInterruptedToolCallIds: [
      ...queuedInterruptedToolCallIds,
    ],
    preparedToolContext,
    ...(overrideModel ? { overrideModel } : {}),
  };
}
