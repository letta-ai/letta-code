import type WebSocket from "ws";
import {
  getAvailableModelHandles,
  getCachedAvailableModels,
  getCachedModelReasoningCapabilities,
} from "@/agent/available-models";
import {
  contextWindowToPreserveForModelSelection,
  getByokOpenAIReasoningTierOptions,
  getModelInfo,
  models,
} from "@/agent/model";
import {
  updateAgentLLMConfig,
  updateConversationLLMConfig,
} from "@/agent/modify";
import {
  catalogHasDistinctMaxTier,
  formatXhighEffortLabel,
} from "@/agent/reasoning-effort-label";
import { refreshModelCatalog } from "@/agent/remote-model-catalog";
import { getBackend } from "@/backend";
import { isCloudServerUrl } from "@/backend/api/server-url";
import { resolveBackendMode } from "@/backend/backend-mode";
import {
  buildByokProviderAliases,
  buildOpenAICompatibleProxyProviderNames,
  listModelProviders,
} from "@/providers/byok-providers";
import { settingsManager } from "@/settings-manager";
import {
  prepareToolExecutionContextForScope,
  type ToolsetName,
  type ToolsetPreference,
} from "@/tools/toolset";
import { formatToolsetName } from "@/tools/toolset-labels";
import type {
  ListModelsResponseMessage,
  ListModelsResponseModelEntry,
  UpdateModelPayload,
  UpdateModelResponseMessage,
  UpdateToolsetResponseMessage,
} from "@/types/protocol_v2";
import {
  isOpenAICompatibleProxyModel,
  OPENAI_COMPATIBLE_PROXY_UPDATE_ARG,
} from "@/utils/openai-endpoint";
import {
  createListenerAgentModContext,
  createListenerModEvents,
  ensureListenerModAdaptersForAgent,
} from "@/websocket/listener/mod-adapter";
import {
  isListModelsCommand,
  isUpdateModelCommand,
  isUpdateToolsetCommand,
} from "@/websocket/listener/protocol-inbound";
import {
  emitRuntimeStateUpdates,
  emitStatusDelta,
} from "@/websocket/listener/protocol-outbound";
import type { ListenerTransport } from "@/websocket/listener/transport";
import type {
  ConversationRuntime,
  ListenerRuntime,
} from "@/websocket/listener/types";
import {
  availableModelUpdateArgs,
  buildListModelsEntries,
  buildNativeModelEntry,
  findAvailableModelForPreset,
} from "./model-catalog";
import type {
  GetOrCreateScopedRuntime,
  RunDetachedListenerTask,
  SafeSocketSend,
} from "./types";

export type ResolvedModelForUpdate = {
  id: string;
  handle: string;
  label: string;
  updateArgs?: Record<string, unknown>;
};

type ModelToolsetCommandContext = {
  socket: WebSocket;
  runtime: ListenerRuntime;
  safeSocketSend: SafeSocketSend;
  runDetachedListenerTask: RunDetachedListenerTask;
  getOrCreateScopedRuntime: GetOrCreateScopedRuntime;
};

type ModelScopeSnapshot = {
  agentName?: string | null;
  modelHandle: string | null;
  llmConfig: {
    model?: string | null;
    model_endpoint_type?: string | null;
    context_window?: number | null;
  } | null;
};

export type CurrentModelStatus = {
  modelHandle: string | null;
  modelLabel: string;
  scope: "agent" | "conversation";
};

function inferProviderTypeFromRegistryHandle(
  modelHandle: string,
): string | undefined {
  const provider = modelHandle.split("/")[0];
  if (!provider) return undefined;
  if (provider === "openai-codex" || provider === "chatgpt-plus-pro") {
    return "chatgpt_oauth";
  }
  if (
    provider === "anthropic" ||
    provider === "bedrock" ||
    provider === "google_ai" ||
    provider === "google_vertex" ||
    provider === "minimax" ||
    provider === "openai" ||
    provider === "openrouter" ||
    provider === "zai"
  ) {
    return provider;
  }
  return undefined;
}

function buildModelHandleFromConfig(
  config: ModelScopeSnapshot["llmConfig"],
): string | null {
  if (!config) return null;
  if (config.model_endpoint_type && config.model) {
    return `${config.model_endpoint_type}/${config.model}`;
  }
  return config.model ?? null;
}

function providerTypeFromModelSettings(
  modelSettings: Record<string, unknown> | null,
): string | null {
  const providerType = modelSettings?.provider_type;
  return typeof providerType === "string" ? providerType : null;
}

function withContextWindow(
  baseConfig: ModelScopeSnapshot["llmConfig"],
  contextWindow?: number,
): ModelScopeSnapshot["llmConfig"] {
  return {
    ...(baseConfig ?? {}),
    ...(typeof contextWindow === "number"
      ? { context_window: contextWindow }
      : {}),
  };
}

export async function getCurrentModelScopeSnapshot(params: {
  agentId: string | null;
  conversationId: string;
}): Promise<ModelScopeSnapshot> {
  const backend = getBackend();
  if (!params.agentId) {
    const conversation = await backend.retrieveConversation(
      params.conversationId,
      { query: { include_context_message_ids: false } },
    );
    const record = conversation as unknown as Record<string, unknown>;
    return {
      modelHandle: typeof record.model === "string" ? record.model : null,
      llmConfig: withContextWindow(
        (record.model_settings as ModelScopeSnapshot["llmConfig"]) ?? null,
        typeof record.context_window_limit === "number"
          ? record.context_window_limit
          : undefined,
      ),
    };
  }

  const [agent, conversation] = await Promise.all([
    backend.retrieveAgent(params.agentId),
    params.conversationId === "default"
      ? undefined
      : backend.retrieveConversation(params.conversationId, {
          query: { include_context_message_ids: false },
        }),
  ]);
  const agentRecord = agent as unknown as Record<string, unknown>;
  const agentModelHandle =
    typeof agent.model === "string" && agent.model.length > 0
      ? agent.model
      : buildModelHandleFromConfig(
          agent.llm_config as ModelScopeSnapshot["llmConfig"],
        );
  const agentContextWindow =
    typeof agentRecord.context_window_limit === "number"
      ? agentRecord.context_window_limit
      : typeof agent.llm_config?.context_window === "number"
        ? agent.llm_config.context_window
        : undefined;

  if (!conversation) {
    return {
      agentName: agent.name,
      modelHandle: agentModelHandle,
      llmConfig: withContextWindow(
        agent.llm_config as ModelScopeSnapshot["llmConfig"],
        agentContextWindow,
      ),
    };
  }

  const conversationRecord = conversation as unknown as Record<string, unknown>;
  const conversationModel =
    typeof conversationRecord.model === "string"
      ? conversationRecord.model
      : null;
  const conversationContextWindow =
    typeof conversationRecord.context_window_limit === "number"
      ? conversationRecord.context_window_limit
      : undefined;

  return {
    agentName: agent.name,
    modelHandle: conversationModel ?? agentModelHandle,
    llmConfig: withContextWindow(
      agent.llm_config as ModelScopeSnapshot["llmConfig"],
      conversationContextWindow ?? agentContextWindow,
    ),
  };
}

export async function getCurrentModelStatusForRuntime(params: {
  agentId: string | null;
  conversationId: string;
}): Promise<CurrentModelStatus> {
  const snapshot = await getCurrentModelScopeSnapshot(params);
  const modelInfo = snapshot.modelHandle
    ? getModelInfo(snapshot.modelHandle)
    : null;
  return {
    modelHandle: snapshot.modelHandle,
    modelLabel: modelInfo?.label ?? snapshot.modelHandle ?? "unknown",
    scope: params.conversationId === "default" ? "agent" : "conversation",
  };
}

function resolveModelForUpdateBase(
  payload: UpdateModelPayload,
): ResolvedModelForUpdate | null {
  const availableModels = getCachedAvailableModels() ?? [];
  if (typeof payload.model_id === "string" && payload.model_id.length > 0) {
    const byId = getModelInfo(payload.model_id);
    if (byId) {
      const explicitHandle =
        typeof payload.model_handle === "string" &&
        payload.model_handle !== byId.id &&
        payload.model_handle.length > 0
          ? payload.model_handle
          : null;
      const providerType = inferProviderTypeFromRegistryHandle(byId.handle);
      const availableModel = explicitHandle
        ? availableModels.find((model) => model.handle === explicitHandle)
        : resolveBackendMode() === "api" && isCloudServerUrl()
          ? undefined
          : findAvailableModelForPreset(byId.handle, availableModels);
      const availableUpdateArgs = availableModelUpdateArgs(availableModel);
      const updateArgs =
        byId.updateArgs || availableUpdateArgs
          ? {
              ...((byId.updateArgs as Record<string, unknown> | undefined) ??
                {}),
              ...(availableUpdateArgs ?? {}),
            }
          : undefined;
      if (
        (explicitHandle || availableModel) &&
        updateArgs &&
        (availableModel?.providerType || providerType) &&
        typeof updateArgs.provider_type !== "string"
      ) {
        updateArgs.provider_type = availableModel?.providerType ?? providerType;
      }

      return {
        id: byId.id,
        handle: explicitHandle ?? availableModel?.handle ?? byId.handle,
        label: byId.label,
        updateArgs,
      };
    }

    const nativeModel = availableModels.find(
      (model) => model.handle === payload.model_id,
    );
    if (nativeModel || payload.model_id.includes("/")) {
      const explicitHandle =
        typeof payload.model_handle === "string" &&
        payload.model_handle.length > 0
          ? payload.model_handle
          : null;
      const entry = nativeModel ? buildNativeModelEntry(nativeModel) : null;
      return {
        id: payload.model_id,
        handle: explicitHandle ?? payload.model_id,
        label: entry?.label ?? payload.model_id,
        updateArgs: entry?.updateArgs,
      };
    }
  }

  if (
    typeof payload.model_handle === "string" &&
    payload.model_handle.length > 0
  ) {
    const exactByHandle = models.find((m) => m.handle === payload.model_handle);
    if (exactByHandle) {
      return {
        id: exactByHandle.id,
        handle: exactByHandle.handle,
        label: exactByHandle.label,
        updateArgs:
          exactByHandle.updateArgs &&
          typeof exactByHandle.updateArgs === "object"
            ? ({ ...exactByHandle.updateArgs } as Record<string, unknown>)
            : undefined,
      };
    }

    const nativeModel = availableModels.find(
      (model) => model.handle === payload.model_handle,
    );
    const entry = nativeModel ? buildNativeModelEntry(nativeModel) : null;
    return {
      id: payload.model_handle,
      handle: payload.model_handle,
      label: entry?.label ?? payload.model_handle,
      updateArgs: entry?.updateArgs,
    };
  }

  return null;
}

const PROXY_REASONING_ID_PREFIX = "proxy-reasoning:";

function proxyReasoningVariants(
  entry: ResolvedModelForUpdate,
  proxyProviders: ReadonlySet<string>,
  capabilities: ReturnType<typeof getCachedModelReasoningCapabilities>,
) {
  const providerName = entry.handle.split("/")[0];
  if (
    !isOpenAICompatibleProxyModel(
      entry.updateArgs?.provider_type,
      entry.updateArgs?.[OPENAI_COMPATIBLE_PROXY_UPDATE_ARG],
    ) &&
    !(providerName && proxyProviders.has(providerName))
  ) {
    return [];
  }
  const contextWindow = entry.updateArgs?.context_window;
  return getByokOpenAIReasoningTierOptions(entry.handle, {
    contextWindow:
      typeof contextWindow === "number" ? contextWindow : undefined,
    reasoningCapabilities: capabilities?.get(entry.handle),
  }).map(({ effort }) => ({
    ...entry,
    id: `${PROXY_REASONING_ID_PREFIX}${effort ?? "default"}:${entry.id}`,
    updateArgs: {
      ...entry.updateArgs,
      provider_type: "openai",
      [OPENAI_COMPATIBLE_PROXY_UPDATE_ARG]: true,
      reasoning_effort: effort,
    },
  }));
}

export async function resolveModelForUpdateWithInventory(
  payload: UpdateModelPayload,
): Promise<ResolvedModelForUpdate | null> {
  const variantId = payload.model_id?.startsWith(PROXY_REASONING_ID_PREFIX)
    ? payload.model_id
    : undefined;
  const baseId = variantId?.split(":").slice(2).join(":");
  if (variantId && !baseId) return null;
  const handle = payload.model_handle ?? baseId ?? payload.model_id;
  if (
    resolveBackendMode() === "api" &&
    isCloudServerUrl() &&
    handle?.includes("/") &&
    !models.some((model) => model.handle === handle) &&
    !getCachedAvailableModels()?.some((model) => model.handle === handle)
  ) {
    await getAvailableModelHandles();
  }
  if (!variantId) return resolveModelForUpdate(payload);
  const base = resolveModelForUpdateBase({ model_id: baseId });
  if (!base || (payload.model_handle && payload.model_handle !== base.handle))
    return null;
  const providers = await listModelProviders().catch(() => []);
  return (
    proxyReasoningVariants(
      base,
      buildOpenAICompatibleProxyProviderNames(providers),
      getCachedModelReasoningCapabilities(),
    ).find(({ id }) => id === variantId) ?? null
  );
}

export function resolveModelForUpdate(
  payload: UpdateModelPayload,
): ResolvedModelForUpdate | null {
  const resolved = resolveModelForUpdateBase(payload);
  const acceptsDeviceReasoningEffort =
    resolved?.updateArgs?.[OPENAI_COMPATIBLE_PROXY_UPDATE_ARG] === true ||
    resolved?.updateArgs?.provider_type === "chatgpt_oauth" ||
    (resolved !== null &&
      inferProviderTypeFromRegistryHandle(resolved.handle) === "chatgpt_oauth");
  if (
    !resolved ||
    payload.reasoning_effort === undefined ||
    !acceptsDeviceReasoningEffort
  ) {
    return resolved;
  }
  return {
    ...resolved,
    updateArgs: {
      ...resolved.updateArgs,
      reasoning_effort: payload.reasoning_effort,
    },
  };
}

function formatEffortSuffix(
  modelLabel: string,
  updateArgs?: Record<string, unknown>,
  modelHandle?: string,
): string {
  if (!updateArgs) return "";
  const effort = updateArgs.reasoning_effort;
  if (typeof effort !== "string" || effort.length === 0) return "";
  const labels: Record<string, string> = {
    none: "No Reasoning",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: formatXhighEffortLabel(
      catalogHasDistinctMaxTier({ modelLabel, modelHandle }),
    ),
    max: "Max",
  };
  return ` (${labels[effort] ?? effort})`;
}

export function buildModelUpdateStatusMessage(params: {
  modelLabel: string;
  toolsetError: string | null;
  updateArgs?: Record<string, unknown>;
  modelHandle?: string;
}): { message: string; level: "info" | "warning" } {
  const { modelLabel, toolsetError, updateArgs, modelHandle } = params;
  let message = `Model updated to ${modelLabel}${formatEffortSuffix(modelLabel, updateArgs, modelHandle)}.`;
  if (toolsetError) {
    message += ` Warning: toolset switch failed (${toolsetError}).`;
    return { message, level: "warning" };
  }
  return { message, level: "info" };
}

export async function applyModelUpdateForRuntime(params: {
  socket: ListenerTransport;
  listener: ListenerRuntime;
  scopedRuntime: ConversationRuntime;
  requestId: string;
  model: ResolvedModelForUpdate;
}): Promise<UpdateModelResponseMessage> {
  const { socket, listener, scopedRuntime, requestId, model } = params;
  const agentId = scopedRuntime.agentId;
  const conversationId = scopedRuntime.conversationId;

  const isDefaultConversation = conversationId === "default";
  if (isDefaultConversation && !agentId) {
    return {
      type: "update_model_response",
      request_id: requestId,
      success: false,
      error: "Agent-free runtimes require a persisted conversation",
    };
  }

  const updateArgs: Record<string, unknown> = {
    ...(model.updateArgs ?? {}),
    parallel_tool_calls: true,
  };
  const selectedContextWindow =
    typeof updateArgs.context_window === "number"
      ? updateArgs.context_window
      : undefined;
  const currentModelScope = await getCurrentModelScopeSnapshot({
    agentId,
    conversationId,
  });
  const preservedContextWindow = contextWindowToPreserveForModelSelection({
    currentModelHandle: currentModelScope.modelHandle,
    currentLlmConfig: currentModelScope.llmConfig,
    selectedModelHandle: model.handle,
    selectedContextWindow,
  });
  const updateOptions =
    preservedContextWindow !== undefined
      ? { contextWindowOverride: preservedContextWindow }
      : undefined;
  const updateArgsForRequest = { ...updateArgs };

  let modelSettings: Record<string, unknown> | null = null;
  let appliedTo: "agent" | "conversation";

  if (isDefaultConversation && agentId) {
    const updatedAgent = await updateAgentLLMConfig(
      agentId,
      model.handle,
      updateArgsForRequest,
      updateOptions,
    );
    modelSettings =
      (updatedAgent.model_settings as
        | Record<string, unknown>
        | null
        | undefined) ?? null;
    appliedTo = "agent";
  } else {
    const updatedConversation = await updateConversationLLMConfig(
      conversationId,
      model.handle,
      updateArgsForRequest,
      updateOptions,
    );
    modelSettings =
      ((
        updatedConversation as {
          model_settings?: Record<string, unknown> | null;
        }
      ).model_settings as Record<string, unknown> | null | undefined) ?? null;
    appliedTo = "conversation";
  }

  let toolsetError: string | null = null;

  try {
    const modAdapters = agentId
      ? await ensureListenerModAdaptersForAgent(listener, agentId)
      : [];
    const preparedToolContext = await prepareToolExecutionContextForScope({
      agentId,
      conversationId,
      overrideModel: model.handle,
      overrideProviderType:
        providerTypeFromModelSettings(modelSettings) ??
        inferProviderTypeFromRegistryHandle(model.handle) ??
        null,
      ...(agentId
        ? { modContext: createListenerAgentModContext(agentId) }
        : {}),
      modAdapters,
      modEvents: createListenerModEvents(modAdapters),
    });
    scopedRuntime.currentToolset = preparedToolContext.toolset;
    scopedRuntime.currentToolsetPreference =
      preparedToolContext.toolsetPreference;
    scopedRuntime.currentLoadedTools =
      preparedToolContext.preparedToolContext.loadedToolNames;
  } catch (error) {
    toolsetError =
      error instanceof Error ? error.message : "Failed to switch toolset";
  }

  const { message: statusMessage, level: statusLevel } =
    buildModelUpdateStatusMessage({
      modelLabel: model.label,
      toolsetError,
      updateArgs: model.updateArgs,
      modelHandle: model.handle,
    });

  emitStatusDelta(socket, scopedRuntime, {
    message: statusMessage,
    level: statusLevel,
    agentId,
    conversationId,
  });

  emitRuntimeStateUpdates(listener, {
    agent_id: agentId,
    conversation_id: conversationId,
  });

  return {
    type: "update_model_response",
    request_id: requestId,
    success: true,
    runtime: {
      agent_id: agentId,
      conversation_id: conversationId,
    },
    applied_to: appliedTo,
    model_id: model.id,
    model_handle: model.handle,
    model_settings: modelSettings,
  };
}

export async function applyToolsetUpdateForRuntime(params: {
  socket: WebSocket;
  listener: ListenerRuntime;
  scopedRuntime: ConversationRuntime;
  requestId: string;
  toolsetPreference: ToolsetPreference;
}): Promise<UpdateToolsetResponseMessage> {
  const { socket, listener, scopedRuntime, requestId, toolsetPreference } =
    params;
  const agentId = scopedRuntime.agentId;
  const conversationId = scopedRuntime.conversationId;

  const settingsScopeId = agentId ?? conversationId;
  const previousToolNames = scopedRuntime.currentLoadedTools;
  let nextToolset: ToolsetName;
  const previousToolsetPreference = (() => {
    try {
      return settingsManager.getToolsetPreference(
        settingsScopeId,
        conversationId,
      );
    } catch {
      return scopedRuntime.currentToolsetPreference;
    }
  })();

  try {
    settingsManager.setToolsetPreference(
      settingsScopeId,
      toolsetPreference,
      conversationId,
    );
    const modAdapters = agentId
      ? await ensureListenerModAdaptersForAgent(listener, agentId)
      : [];
    const preparedToolContext = await prepareToolExecutionContextForScope({
      agentId,
      conversationId,
      ...(agentId
        ? { modContext: createListenerAgentModContext(agentId) }
        : {}),
      modAdapters,
      modEvents: createListenerModEvents(modAdapters),
    });
    nextToolset = preparedToolContext.toolset;
    scopedRuntime.currentToolset = preparedToolContext.toolset;
    scopedRuntime.currentToolsetPreference =
      preparedToolContext.toolsetPreference;
    scopedRuntime.currentLoadedTools =
      preparedToolContext.preparedToolContext.loadedToolNames;
  } catch (error) {
    settingsManager.setToolsetPreference(
      settingsScopeId,
      previousToolsetPreference,
      conversationId,
    );
    throw error;
  }

  const toolsChanged =
    JSON.stringify(previousToolNames) !==
    JSON.stringify(scopedRuntime.currentLoadedTools);

  const statusMessage =
    toolsetPreference === "auto"
      ? `Toolset mode set to auto (currently ${formatToolsetName(nextToolset)}).`
      : `Switched toolset to ${formatToolsetName(nextToolset)} (manual override).`;

  emitStatusDelta(socket, scopedRuntime, {
    message: statusMessage,
    level: toolsChanged ? "info" : "info",
    agentId,
    conversationId,
  });

  emitRuntimeStateUpdates(listener, {
    agent_id: agentId,
    conversation_id: conversationId,
  });

  return {
    type: "update_toolset_response",
    request_id: requestId,
    success: true,
    runtime: {
      agent_id: agentId,
      conversation_id: conversationId,
    },
    current_toolset: nextToolset,
    current_toolset_preference: toolsetPreference,
  };
}

export async function buildListModelsResponse(
  requestId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<ListModelsResponseMessage> {
  const cloud = resolveBackendMode() === "api" && isCloudServerUrl();
  const handles = getAvailableModelHandles(
    options.forceRefresh === true ? { forceRefresh: true } : undefined,
  );
  const catalogRefresh = refreshModelCatalog(
    options.forceRefresh === true ? { force: true } : undefined,
  );
  const providersRequest = options.forceRefresh
    ? Promise.allSettled([handles, catalogRefresh]).then(() =>
        listModelProviders(true),
      )
    : listModelProviders();
  const [handlesResult, providersResult] = await Promise.allSettled([
    handles,
    providersRequest,
    catalogRefresh,
  ]);

  const providers =
    providersResult.status === "fulfilled" ? providersResult.value : [];
  const byokProviderAliases = buildByokProviderAliases(providers);
  const proxyProviders = buildOpenAICompatibleProxyProviderNames(providers);
  const capabilities = getCachedModelReasoningCapabilities();
  const entries = buildListModelsEntries(
    handlesResult.status === "fulfilled" ? handlesResult.value.models : [],
    { cloud },
  ).flatMap((entry): ListModelsResponseModelEntry[] => {
    const variants = proxyReasoningVariants(
      entry,
      proxyProviders,
      capabilities,
    );
    return variants.length > 0
      ? variants.map((variant) => ({ ...entry, ...variant }))
      : [entry];
  });

  const availableHandles: string[] | null = cloud
    ? [...new Set(entries.map((entry) => entry.handle))]
    : handlesResult.status === "fulfilled"
      ? [...handlesResult.value.handles]
      : null;

  return {
    type: "list_models_response",
    request_id: requestId,
    success: true,
    entries,
    available_handles: availableHandles,
    byok_provider_aliases: byokProviderAliases,
  };
}

export function handleModelToolsetCommand(
  parsed: unknown,
  context: ModelToolsetCommandContext,
): boolean {
  const {
    socket,
    runtime,
    safeSocketSend,
    runDetachedListenerTask,
    getOrCreateScopedRuntime,
  } = context;

  if (isListModelsCommand(parsed)) {
    runDetachedListenerTask("list_models", async () => {
      try {
        const response = await buildListModelsResponse(parsed.request_id, {
          forceRefresh: parsed.force === true,
        });
        safeSocketSend(
          socket,
          response,
          "listener_list_models_send_failed",
          "listener_list_models",
        );
      } catch (error) {
        safeSocketSend(
          socket,
          {
            type: "list_models_response",
            request_id: parsed.request_id,
            success: false,
            entries: [],
            error:
              error instanceof Error ? error.message : "Failed to list models",
          },
          "listener_list_models_send_failed",
          "listener_list_models",
        );
      }
    });
    return true;
  }

  if (isUpdateModelCommand(parsed)) {
    runDetachedListenerTask("update_model", async () => {
      const scopedRuntime = getOrCreateScopedRuntime(
        runtime,
        parsed.runtime.agent_id,
        parsed.runtime.conversation_id,
      );

      let resolvedModel: ResolvedModelForUpdate | null = null;
      try {
        resolvedModel = await resolveModelForUpdateWithInventory(
          parsed.payload,
        );
        if (!resolvedModel) {
          throw new Error(
            "Model not found. Provide a valid model_id from list_models or a model_handle.",
          );
        }
        const response = await applyModelUpdateForRuntime({
          socket,
          listener: runtime,
          scopedRuntime,
          requestId: parsed.request_id,
          model: resolvedModel,
        });
        safeSocketSend(
          socket,
          response,
          "listener_update_model_send_failed",
          "listener_update_model",
        );
      } catch (error) {
        const failure: UpdateModelResponseMessage = {
          type: "update_model_response",

          request_id: parsed.request_id,
          success: false,
          runtime: {
            agent_id: parsed.runtime.agent_id,
            conversation_id: parsed.runtime.conversation_id,
          },
          model_id: resolvedModel?.id ?? parsed.payload.model_id,
          model_handle: resolvedModel?.handle ?? parsed.payload.model_handle,
          error:
            error instanceof Error ? error.message : "Failed to update model",
        };
        safeSocketSend(
          socket,
          failure,
          "listener_update_model_send_failed",
          "listener_update_model",
        );
      }
    });
    return true;
  }

  if (isUpdateToolsetCommand(parsed)) {
    runDetachedListenerTask("update_toolset", async () => {
      const scopedRuntime = getOrCreateScopedRuntime(
        runtime,
        parsed.runtime.agent_id,
        parsed.runtime.conversation_id,
      );

      try {
        const response = await applyToolsetUpdateForRuntime({
          socket,
          listener: runtime,
          scopedRuntime,
          requestId: parsed.request_id,
          toolsetPreference: parsed.toolset_preference,
        });
        safeSocketSend(
          socket,
          response,
          "listener_update_toolset_send_failed",
          "listener_update_toolset",
        );
      } catch (error) {
        const failure: UpdateToolsetResponseMessage = {
          type: "update_toolset_response",
          request_id: parsed.request_id,
          success: false,
          runtime: {
            agent_id: parsed.runtime.agent_id,
            conversation_id: parsed.runtime.conversation_id,
          },
          error:
            error instanceof Error ? error.message : "Failed to update toolset",
        };
        safeSocketSend(
          socket,
          failure,
          "listener_update_toolset_send_failed",
          "listener_update_toolset",
        );
      }
    });
    return true;
  }

  return false;
}
