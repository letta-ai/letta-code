import type {
  AgentCreateParams,
  AgentState,
} from "@letta-ai/letta-client/resources/agents/agents";
import type {
  Conversation,
  ConversationCreateParams,
} from "@letta-ai/letta-client/resources/conversations/conversations";
import type WebSocket from "ws";
import { buildCreatedAgentTags, MEMFS_DISABLED_TAG } from "@/agent/agent-tags";
import { createAgentWithBaseToolsRecovery } from "@/agent/create";
import { DEFAULT_CREATED_AGENT_BASE_TOOLS } from "@/agent/create-agent-request";
import { type ConversationUpdateBody, getBackend } from "@/backend";
import {
  createEphemeralConversation,
  type EphemeralConversationCreateBody,
} from "@/backend/api/ephemeral-conversations";
import { migratePermissionMode } from "@/permissions/mode";
import { canonicalizeRoot } from "@/permissions/sandbox-policy";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { detectSandboxBackend } from "@/sandbox/availability";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import type { InputRuntimeSettings } from "@/types/input-create-message";
import type { RuntimeScope, RuntimeStartCommand } from "@/types/protocol_v2";
import {
  getOrCreateProcessTransport,
  subscribeListenerConnection,
} from "@/websocket/listener/connection";
import { getBootWorkingDirectory } from "@/websocket/listener/cwd";
import { switchConversationWorkingDirectory } from "@/websocket/listener/cwd-change";
import { registerRuntimeExternalTools } from "@/websocket/listener/external-tools";
import { isOutboundOwnerClosed } from "@/websocket/listener/outbound-order";
import {
  getOrCreateConversationPermissionModeStateRef,
  getPermissionModeScopeKey,
  persistPermissionModeMapForRuntime,
} from "@/websocket/listener/permission-mode";
import { scheduleQueuePump } from "@/websocket/listener/queue";
import { markLocalTurnScope } from "@/websocket/listener/runtime";
import { isRuntimeStartCommand } from "@/websocket/listener/runtime-start-validation";
import { assertRuntimeWorkspaceSandboxChangeAllowed } from "@/websocket/listener/runtime-workspace-sandbox";
import { SingleFlight } from "@/websocket/listener/single-flight";
import { expectInboundTeleport } from "@/websocket/listener/teleport";
import { isListenerTransportOpen } from "@/websocket/listener/transport";
import type {
  ConversationRuntime,
  ListenerConnectionId,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "@/websocket/listener/types";
import type {
  GetOrCreateScopedRuntime,
  RunDetachedListenerTask,
  SafeSocketSend,
} from "./types";

type RuntimeSettingsContext = {
  assertTurnOwner?: () => void;
  ownsActiveTurn?: boolean;
  runtime: ListenerRuntime;
  socket: import("@/websocket/listener/transport").ListenerTransport;
};

type RuntimeStartScope = RuntimeScope<string | null>;

type ReplaySyncStateForRuntime = (
  listenerRuntime: ListenerRuntime,
  socket: WebSocket,
  scope: RuntimeStartScope,
  opts?: {
    recoverApprovals?: boolean;
    forceDeviceStatus?: boolean;
    connectionId?: string;
  },
) => Promise<void>;

type RuntimeStartCommandContext = {
  socket: WebSocket;
  connectionId: ListenerConnectionId;
  runtime: ListenerRuntime;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
  getOrCreateScopedRuntime: GetOrCreateScopedRuntime;
  replaySyncStateForRuntime: ReplaySyncStateForRuntime;
  queuePumpOptions?: StartListenerOptions;
  processQueuedTurn?: ProcessQueuedTurn;
  createEphemeralConversation?: typeof createEphemeralConversation;
  retrieveConversation?: (conversationId: string) => Promise<Conversation>;
};

type CreatedResources = {
  agent: boolean;
  conversation: boolean;
};

function buildDefaultConversation(agent: AgentState): Conversation {
  const now = new Date().toISOString();
  return {
    id: "default",
    agent_id: agent.id,
    archived: false,
    archived_at: null,
    created_at: now,
    updated_at: now,
    last_message_at: null,
    summary: null,
    in_context_message_ids: [],
  } as Conversation;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function hasString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function buildRuntimeScope(
  agent: AgentState | null,
  conversation: Conversation,
): RuntimeStartScope {
  return {
    agent_id: agent?.id ?? null,
    conversation_id: conversation.id,
  };
}

function sendRuntimeStartResponse(
  context: RuntimeStartCommandContext,
  parsed: RuntimeStartCommand,
  response: {
    success: boolean;
    runtime: RuntimeStartScope | null;
    agent: AgentState | null;
    conversation: Conversation | null;
    created: CreatedResources;
    error?: string;
  },
): boolean {
  return context.safeSocketSend(
    context.socket,
    {
      type: "runtime_start_response",
      request_id: parsed.request_id,
      ...response,
      ...(response.success && parsed.execution_settings !== undefined
        ? { execution_settings: parsed.execution_settings }
        : {}),
    },
    "listener_runtime_start_send_failed",
    "listener_runtime_start",
  );
}

function validateRuntimeStartShape(parsed: RuntimeStartCommand): void {
  const hasAgentId = hasString(parsed.agent_id);
  const hasCreateAgent = parsed.create_agent !== undefined;
  const hasConversationId = hasString(parsed.conversation_id);
  const hasCreateConversation = parsed.create_conversation !== undefined;

  if (parsed.agent_id !== undefined && !hasAgentId) {
    throw new Error("runtime_start agent_id must be a non-empty string");
  }
  if (parsed.conversation_id !== undefined && !hasConversationId) {
    throw new Error("runtime_start conversation_id must be a non-empty string");
  }
  if (hasAgentId && hasCreateAgent) {
    throw new Error(
      "runtime_start agent_id cannot be combined with create_agent",
    );
  }
  if (
    !hasAgentId &&
    !hasCreateAgent &&
    !hasConversationId &&
    !hasCreateConversation
  ) {
    throw new Error("runtime_start requires an agent or conversation");
  }
  if (hasConversationId && hasCreateConversation) {
    throw new Error(
      "runtime_start conversation_id cannot be combined with create_conversation",
    );
  }
}

export function applyCreatedAgentServerToolDefaults(
  body: AgentCreateParams,
): AgentCreateParams {
  if (
    body.tools !== undefined ||
    body.include_base_tools !== undefined ||
    body.include_base_tool_rules !== undefined
  ) {
    return body;
  }
  return {
    ...body,
    tools: [...DEFAULT_CREATED_AGENT_BASE_TOOLS],
    include_base_tools: false,
    include_base_tool_rules: false,
  };
}

const agentReads = new SingleFlight<AgentState>();
const conversationReads = new SingleFlight<Conversation>();

async function resolveRuntimeStartAgent(
  parsed: RuntimeStartCommand,
  created: CreatedResources,
): Promise<AgentState | null> {
  if (!parsed.create_agent && !hasString(parsed.agent_id)) return null;

  const backend = getBackend();
  if (parsed.create_agent) {
    const withMemfs = parsed.create_agent.memfs !== false;
    const { prepareRawCreateAgentBodyForMemfs, enableMemfsIfCloud } =
      await import("@/agent/memory-filesystem");
    const requestedBody = applyCreatedAgentServerToolDefaults(
      parsed.create_agent.body,
    );
    const createBody = withMemfs
      ? requestedBody
      : {
          ...requestedBody,
          tags: buildCreatedAgentTags({
            enableMemfs: false,
            tags: [
              ...(Array.isArray(requestedBody.tags) ? requestedBody.tags : []),
              MEMFS_DISABLED_TAG,
            ],
          }),
        };
    const appliedHarnessToolDefaults =
      requestedBody !== parsed.create_agent.body;
    const body = withMemfs
      ? await prepareRawCreateAgentBodyForMemfs(createBody)
      : createBody;
    const agent = appliedHarnessToolDefaults
      ? await createAgentWithBaseToolsRecovery(
          (tools) => backend.createAgent({ ...body, tools }),
          [...DEFAULT_CREATED_AGENT_BASE_TOOLS],
        )
      : await backend.createAgent(body);
    if (withMemfs) {
      void enableMemfsIfCloud(agent.id);
    } else {
      settingsManager.setMemfsEnabled(agent.id, false);
    }
    created.agent = true;
    if (parsed.create_agent.pin_global !== false) {
      settingsManager.pinAgent(agent.id);
    }
    return agent;
  }

  const id = parsed.agent_id as string;
  return agentReads.run(backend, id, () => backend.retrieveAgent(id));
}

async function resolveRuntimeStartConversation(
  parsed: RuntimeStartCommand,
  agent: AgentState | null,
  created: CreatedResources,
  createEphemeral: (
    body: EphemeralConversationCreateBody,
  ) => Promise<
    Conversation | Awaited<ReturnType<typeof createEphemeralConversation>>
  >,
  retrieveConversation: (conversationId: string) => Promise<Conversation>,
): Promise<Conversation> {
  const backend = getBackend();
  if (hasString(parsed.conversation_id)) {
    if (parsed.conversation_id === "default") {
      if (!agent) {
        throw new Error("Agent-free runtimes require a persisted conversation");
      }
      return buildDefaultConversation(agent);
    }
    const conversation = await retrieveConversation(parsed.conversation_id);
    const conversationAgentId = conversation.agent_id ?? null;
    if (conversationAgentId !== (agent?.id ?? null)) {
      throw new Error(
        agent
          ? `Conversation ${conversation.id} belongs to ${conversationAgentId}, not ${agent.id}`
          : `Conversation ${conversation.id} is agent-backed; provide agent_id`,
      );
    }
    return conversation;
  }

  if (!agent) {
    const body = parsed.create_conversation?.body as
      | EphemeralConversationCreateBody
      | undefined;
    if (!body || !hasString(body.model) || typeof body.system !== "string") {
      throw new Error(
        "Agent-free conversation creation requires body.model and body.system",
      );
    }
    const conversation = await createEphemeral(body);
    created.conversation = true;
    return conversation as unknown as Conversation;
  }
  const conversation = await backend.createConversation({
    ...(parsed.create_conversation?.body ?? {}),
    agent_id: agent.id,
  } as ConversationCreateParams);
  created.conversation = true;
  return conversation;
}

const LEGACY_SUMMARY_PREFIX_BY_SOURCE_TAG: Readonly<Record<string, string>> = {
  "channel:discord": "discord",
  "channel:slack": "slack",
  "channel:telegram": "telegram",
  "origin:schedule": "schedule",
};

function removeMatchingSourcePrefix(
  summary: string | null | undefined,
  sourceTags: readonly string[],
): string | null | undefined {
  if (typeof summary !== "string") return summary;

  const match = summary.match(/^\s*\[([^\]]+)\]\s*/);
  if (!match) return summary;

  const prefix = match[1]?.trim().toLowerCase();
  const matchesSourceTag = sourceTags.some(
    (tag) => LEGACY_SUMMARY_PREFIX_BY_SOURCE_TAG[tag] === prefix,
  );
  return matchesSourceTag ? summary.slice(match[0].length) : summary;
}

async function applyRuntimeStartConversationSourceTags(
  parsed: InputRuntimeSettings,
  conversation: Conversation,
): Promise<Conversation> {
  const sourceTags = parsed.conversation_source_tags;
  if (conversation.id === "default" || !sourceTags?.length) {
    return conversation;
  }

  const currentTags = Reflect.get(conversation, "tags");
  const existingTags = Array.isArray(currentTags)
    ? currentTags.filter((tag): tag is string => typeof tag === "string")
    : [];
  const missingTags = sourceTags.filter((tag) => !existingTags.includes(tag));
  const summary = removeMatchingSourcePrefix(conversation.summary, sourceTags);
  const summaryChanged = summary !== conversation.summary;
  if (missingTags.length === 0 && !summaryChanged) {
    return conversation;
  }

  return getBackend().updateConversation(conversation.id, {
    ...(missingTags.length > 0
      ? { tags: [...new Set([...existingTags, ...missingTags])] }
      : {}),
    ...(summaryChanged ? { summary } : {}),
  } as ConversationUpdateBody);
}

async function applyRuntimeStartState(
  parsed: InputRuntimeSettings,
  context: RuntimeSettingsContext,
  scope: RuntimeStartScope,
  scopedRuntime: ConversationRuntime,
  workspaceSandbox: ConversationRuntime["workspaceSandbox"],
): Promise<void> {
  if (parsed.execution_settings !== undefined) {
    if (
      ((scopedRuntime.turnLifecycle.kind !== "idle" &&
        !context.ownsActiveTurn) ||
        scopedRuntime.queueRuntime.length > 0) &&
      JSON.stringify(scopedRuntime.executionSettings) !==
        JSON.stringify(parsed.execution_settings)
    ) {
      throw new Error(
        "Cannot change execution settings while the conversation has active or queued work",
      );
    }
    scopedRuntime.executionSettings = structuredClone(
      parsed.execution_settings,
    );
  }
  const requestedWorkingDirectory =
    parsed.cwd ??
    workspaceSandbox?.root ??
    getBootWorkingDirectory(context.runtime);
  const canonicalWorkingDirectory = workspaceSandbox
    ? canonicalizeRoot(requestedWorkingDirectory)
    : requestedWorkingDirectory;
  if (
    workspaceSandbox &&
    canonicalWorkingDirectory !== workspaceSandbox.root &&
    !canonicalWorkingDirectory.startsWith(`${workspaceSandbox.root}/`)
  ) {
    throw new Error(
      "runtime_start cwd must be inside the workspace sandbox root",
    );
  }
  assertRuntimeWorkspaceSandboxChangeAllowed(
    context.runtime,
    scopedRuntime,
    workspaceSandbox,
  );
  scopedRuntime.workspaceSandbox = workspaceSandbox;

  if (
    parsed.skill_sources === undefined &&
    parsed.preserve_skill_sources !== true
  ) {
    scopedRuntime.skillSources = undefined;
    scopedRuntime.bundledSkills = undefined;
    context.runtime.skillSourcesByConversation.delete(scopedRuntime.key);
  } else if (parsed.skill_sources !== undefined) {
    const skillSources = [...new Set(parsed.skill_sources)];
    const bundledSkills = parsed.bundled_skills
      ? [...new Set(parsed.bundled_skills)]
      : undefined;
    scopedRuntime.skillSources = skillSources;
    scopedRuntime.bundledSkills = bundledSkills;
    context.runtime.skillSourcesByConversation.set(scopedRuntime.key, {
      sources: skillSources,
      ...(bundledSkills ? { bundledSkills } : {}),
    });
  }

  if (parsed.mode) {
    const mode = migratePermissionMode(parsed.mode);
    if (!mode) {
      throw new Error(`Unsupported permission mode: ${parsed.mode}`);
    }
    const hadPermissionMode = context.runtime.permissionModeByConversation.has(
      getPermissionModeScopeKey(scope.agent_id, scope.conversation_id),
    );
    const state = getOrCreateConversationPermissionModeStateRef(
      context.runtime,
      scope.agent_id,
      scope.conversation_id,
    );
    if (!(parsed.mode_is_default && state.explicit)) {
      const previousMode = state.mode;
      const explicit = state.explicit;
      state.mode = mode;
      if (!parsed.mode_is_default) state.explicit = true;
      if (
        !hadPermissionMode ||
        previousMode !== mode ||
        explicit !== state.explicit
      )
        persistPermissionModeMapForRuntime(context.runtime);
      if (hadPermissionMode && previousMode !== mode) {
        telemetry.trackPermissionModeChanged({
          agent_id: scope.agent_id,
          conversation_id: scope.conversation_id,
          prev_mode: previousMode,
          new_mode: mode,
          source: "runtime_start",
          mode_is_default: parsed.mode_is_default === true,
        });
      }
    }
  }

  if (parsed.cwd !== undefined || workspaceSandbox) {
    await switchConversationWorkingDirectory({
      runtime: context.runtime,
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      workingDirectory: requestedWorkingDirectory,
      emitStatus: false,
      statusRuntime: scopedRuntime,
      statusSocket: context.socket,
      assertTurnOwner: context.assertTurnOwner,
    });
  }
}

export async function applyInputRuntimeSettings(
  settings: InputRuntimeSettings,
  context: RuntimeSettingsContext,
  scope: RuntimeStartScope,
  scopedRuntime: ConversationRuntime,
): Promise<void> {
  scopedRuntime.inputRuntimeSettings = undefined;
  if (
    settings.conversation_source_tags?.length &&
    scope.conversation_id !== "default"
  ) {
    const conversation = await getBackend().retrieveConversation(
      scope.conversation_id,
    );
    context.assertTurnOwner?.();
    await applyRuntimeStartConversationSourceTags(settings, conversation);
  }
  context.assertTurnOwner?.();
  const workspaceSandbox = settings.workspace_sandbox
    ? resolveWorkspaceSandbox(
        {
          root: settings.workspace_sandbox.root,
          isolationRoot: settings.workspace_sandbox.isolation_root,
        },
        { availability: await detectSandboxBackend() },
      )
    : scopedRuntime.workspaceSandbox;
  context.assertTurnOwner?.();
  await applyRuntimeStartState(
    settings,
    context,
    scope,
    scopedRuntime,
    workspaceSandbox,
  );
  context.assertTurnOwner?.();
  scopedRuntime.inputRuntimeSettings = settings;
}

export async function handleRuntimeStartCommand(
  parsed: RuntimeStartCommand,
  context: RuntimeStartCommandContext,
): Promise<boolean> {
  const { runtime, connectionId, socket } = context;
  let connection = runtime.connections.get(connectionId);
  const assertConnectionOpen = () => {
    const current = runtime.connections.get(connectionId);
    connection ??= current;
    const ownsSocket = connection
      ? connection === current &&
        connection.writer === socket &&
        !connection.cancellation.signal.aborted
      : runtime.connections.size === 0 && !isOutboundOwnerClosed(socket);
    if (!ownsSocket || !isListenerTransportOpen(socket)) {
      throw new Error("App-server connection closed during runtime start");
    }
  };
  const created = { agent: false, conversation: false };
  let agent: AgentState | null = null;
  let conversation: Conversation | null = null;
  let runtimeScope: RuntimeStartScope | null = null;
  let scopedRuntime: ConversationRuntime | null = null;
  let shouldReplayState = false;
  let startResponseSent = false;

  try {
    validateRuntimeStartShape(parsed);
    const backend = getBackend();
    const createEphemeral =
      context.createEphemeralConversation ??
      backend.createEphemeralConversation?.bind(backend) ??
      createEphemeralConversation;
    const retrieveConversation =
      context.retrieveConversation ??
      ((id: string) => backend.retrieveConversation(id));
    const conversationId = parsed.conversation_id;
    const readConversation = (id: string) =>
      conversationReads.run(context.retrieveConversation ?? backend, id, () =>
        retrieveConversation(id),
      );
    if (hasString(conversationId) && conversationId !== "default") {
      const [resolvedAgent, retrieved] = await Promise.all([
        resolveRuntimeStartAgent(parsed, created),
        readConversation(conversationId),
      ]);
      agent = resolvedAgent;
      conversation = await resolveRuntimeStartConversation(
        parsed,
        agent,
        created,
        createEphemeral,
        async () => retrieved,
      );
    } else {
      agent = await resolveRuntimeStartAgent(parsed, created);
      conversation = await resolveRuntimeStartConversation(
        parsed,
        agent,
        created,
        createEphemeral,
        readConversation,
      );
    }
    assertConnectionOpen();
    conversation = await applyRuntimeStartConversationSourceTags(
      parsed,
      conversation,
    );
    runtimeScope = buildRuntimeScope(agent, conversation);
    const workspaceSandbox = parsed.workspace_sandbox
      ? resolveWorkspaceSandbox(
          {
            root: parsed.workspace_sandbox.root,
            isolationRoot: parsed.workspace_sandbox.isolation_root,
          },
          { availability: await detectSandboxBackend() },
        )
      : undefined;
    assertConnectionOpen();
    scopedRuntime = context.getOrCreateScopedRuntime(
      context.runtime,
      runtimeScope.agent_id,
      runtimeScope.conversation_id,
    );
    scopedRuntime.inputRuntimeSettings = undefined;
    await applyRuntimeStartState(
      parsed,
      context,
      runtimeScope,
      scopedRuntime,
      workspaceSandbox,
    );
    assertConnectionOpen();
    if (parsed.teleport_id) {
      expectInboundTeleport(scopedRuntime, parsed.teleport_id);
    }
    markLocalTurnScope(scopedRuntime);
    subscribeListenerConnection(context.runtime, connectionId, runtimeScope);
    registerRuntimeExternalTools(
      context.runtime,
      connectionId,
      runtimeScope,
      parsed.external_tools ?? [],
      parsed.tool_policy,
    );

    if (parsed.wait_for_replay) {
      await context.replaySyncStateForRuntime(
        context.runtime,
        context.socket,
        runtimeScope,
        {
          recoverApprovals: parsed.recover_approvals !== false,
          forceDeviceStatus: parsed.force_device_status !== false,
          connectionId,
        },
      );
    }
    assertConnectionOpen();
    startResponseSent = sendRuntimeStartResponse(context, parsed, {
      success: true,
      runtime: runtimeScope,
      agent,
      conversation,
      created,
    });
    shouldReplayState = startResponseSent && !parsed.wait_for_replay;
  } catch (error) {
    sendRuntimeStartResponse(context, parsed, {
      success: false,
      runtime: null,
      agent,
      conversation,
      created,
      error: getErrorMessage(error, "Failed to start runtime"),
    });
  }

  if (shouldReplayState && runtimeScope) {
    await context.replaySyncStateForRuntime(
      context.runtime,
      context.socket,
      runtimeScope,
      {
        recoverApprovals: parsed.recover_approvals !== false,
        forceDeviceStatus: parsed.force_device_status !== false,
        connectionId: context.connectionId,
      },
    );
  }

  if (
    startResponseSent &&
    scopedRuntime?.queueRuntime?.isEmpty === false &&
    context.queuePumpOptions &&
    context.processQueuedTurn
  ) {
    scheduleQueuePump(
      scopedRuntime,
      getOrCreateProcessTransport(context.runtime),
      context.queuePumpOptions,
      context.processQueuedTurn,
    );
  }

  return true;
}

export function handleRuntimeStartProtocolCommand(
  parsed: unknown,
  context: RuntimeStartCommandContext,
): boolean {
  if (!isRuntimeStartCommand(parsed)) {
    return false;
  }

  context.runDetachedListenerTask("runtime_start", async () => {
    await handleRuntimeStartCommand(parsed, context);
  });
  return true;
}
