import type { ListenerExternalToolNotificationGuard } from "@/tools/external-tool-background-eligibility";
import { enableListenerExternalToolBackground } from "@/tools/external-tool-background-eligibility";
import { EXTERNAL_TOOL_FOREGROUND_INTERRUPTED } from "@/tools/external-tool-types";
import { clampForegroundYieldMs } from "@/tools/foreground-yield";
import { INTERACTIVE_USER_INPUT_TOOL_NAMES } from "@/tools/interactive-policy";
import {
  type ExternalToolDefinition,
  getExecutionContextById,
  registerExternalTools,
  setExternalToolExecutor,
  unregisterExternalTools,
} from "@/tools/manager";
import {
  resolveTurnToolSelection,
  type TurnToolSelection,
} from "@/tools/tool-policy";
import type { InputCreateMessagePayload } from "@/types/input-create-message";
import type {
  ExternalToolCallCancelMessage,
  ExternalToolCallRequestMessage,
  ExternalToolCallResponseCommand,
  ExternalToolDefinitionPayload,
  RuntimeExternalToolsUpdateGroup,
  RuntimeScope,
  RuntimeStartExternalToolsGroup,
  RuntimeToolPolicy,
} from "@/types/protocol_v2";
import { debugLog } from "@/utils/debug";
import { GroupedMap } from "@/utils/grouped-map";
import { createConnectionRequestKey } from "@/websocket/listener/connection";
import { getConversationRuntimeKey } from "@/websocket/listener/runtime";
import { isListenerTransportOpen } from "@/websocket/listener/transport";
import type {
  ListenerConnectionId,
  ListenerConnectionState,
  ListenerRuntime,
} from "@/websocket/listener/types";
import { encodeWireJson, sendWirePayload } from "./wire-payload";

const EXTERNAL_TOOL_CALL_TIMEOUT_MS = 5 * 60 * 1000;
interface RuntimeToolRegistration {
  inputTools?: NonNullable<InputCreateMessagePayload["external_tools"]>;
  controllerId: ListenerConnectionId;
  connectionId: ListenerConnectionId;
  runtimeKey: string;
  tools: ExternalToolDefinition[];
  toolPolicy?: RuntimeToolPolicy;
  sequence: number;
}

const registeredToolsByRuntime = new WeakMap<
  ListenerRuntime,
  GroupedMap<string, RuntimeToolRegistration>
>();
const lastSubmittingConnectionByRuntime = new WeakMap<
  ListenerRuntime,
  GroupedMap<string, ListenerConnectionId>
>();
let nextRegistrationSequence = 0;
const connectionIdByRegistrationKey = new WeakMap<
  ListenerRuntime,
  Map<string, RuntimeToolRegistration>
>();

export function createExternalToolNotificationState(): Pick<
  ListenerRuntime,
  | "externalToolNotificationEpochByConversation"
  | "externalToolNotificationBarrierByConversation"
> {
  return {
    externalToolNotificationEpochByConversation: new Map(),
    externalToolNotificationBarrierByConversation: new Map(),
  };
}

function getPendingExternalToolCalls(runtime: ListenerRuntime) {
  return runtime.pendingExternalToolCalls;
}

function getRegisteredTools(runtime: ListenerRuntime) {
  let registeredTools = registeredToolsByRuntime.get(runtime);
  if (!registeredTools) {
    registeredTools = new GroupedMap((registration) => [
      `connection:${registration.connectionId}`,
      `runtime:${registration.runtimeKey}`,
    ]);
    registeredToolsByRuntime.set(runtime, registeredTools);
  }
  return registeredTools;
}

function getLastSubmittingConnections(runtime: ListenerRuntime) {
  let connections = lastSubmittingConnectionByRuntime.get(runtime);
  if (!connections) {
    connections = new GroupedMap((id) => [id]);
    lastSubmittingConnectionByRuntime.set(runtime, connections);
  }
  return connections;
}

function getConnectionIdsByRegistrationKey(runtime: ListenerRuntime) {
  let controllers = connectionIdByRegistrationKey.get(runtime);
  if (!controllers) {
    controllers = new Map();
    connectionIdByRegistrationKey.set(runtime, controllers);
  }
  return controllers;
}

function getRuntimeKey(runtime: RuntimeScope<string | null>): string {
  return JSON.stringify(["input", runtime.agent_id, runtime.conversation_id]);
}

function getToolRegistrationKey(
  connectionId: ListenerConnectionId,
  runtime: RuntimeScope<string | null>,
  toolName: string,
): string {
  return JSON.stringify([
    "runtime",
    connectionId,
    runtime.agent_id,
    runtime.conversation_id,
    toolName,
  ]);
}

export function captureExternalToolNotificationGuard(
  listener: ListenerRuntime,
  runtimeScope: RuntimeScope<string | null>,
): ListenerExternalToolNotificationGuard | undefined {
  if (listener.intentionallyClosed || !listener.processServicesStarted) {
    return undefined;
  }
  const processServicesGeneration = listener.processServicesGeneration;
  const runtimeKey = getConversationRuntimeKey(
    runtimeScope.agent_id,
    runtimeScope.conversation_id,
  );
  const notificationEpoch =
    listener.externalToolNotificationEpochByConversation.get(runtimeKey) ?? 0;
  const isCurrent = () =>
    !listener.intentionallyClosed &&
    listener.processServicesStarted &&
    listener.processServicesGeneration === processServicesGeneration &&
    (listener.externalToolNotificationEpochByConversation.get(runtimeKey) ??
      0) === notificationEpoch;
  return {
    isCurrent,
    waitUntilCurrent: async () => {
      while (true) {
        const pending =
          listener.externalToolNotificationBarrierByConversation.get(
            runtimeKey,
          );
        if (!pending) return isCurrent();
        await pending;
        if (
          listener.externalToolNotificationBarrierByConversation.get(
            runtimeKey,
          ) === pending
        ) {
          return isCurrent();
        }
      }
    },
  };
}

export function captureNotificationWait(
  listener: ListenerRuntime,
  runtimeScope: RuntimeScope<string | null>,
): () => Promise<boolean> {
  return (
    captureExternalToolNotificationGuard(listener, runtimeScope)
      ?.waitUntilCurrent ?? (async () => false)
  );
}

function toExternalToolDefinition(
  listener: ListenerRuntime,
  tool: ExternalToolDefinitionPayload,
  connectionId: ListenerConnectionId,
  runtimeScope: RuntimeScope<string | null>,
): ExternalToolDefinition {
  const toolDefinition: ExternalToolDefinition = {
    name: tool.name,
    connectionId,
    ...(tool.label !== undefined ? { label: tool.label } : {}),
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.timeout_ms !== undefined ? { timeoutMs: tool.timeout_ms } : {}),
    autoBackground: tool.auto_background ?? true,
    registrationKey: getToolRegistrationKey(
      connectionId,
      runtimeScope,
      tool.name,
    ),
    runtime: {
      agentId: runtimeScope.agent_id ?? undefined,
      conversationId: runtimeScope.conversation_id,
    },
  };
  return enableListenerExternalToolBackground(toolDefinition, {
    createNotificationGuard: () =>
      captureExternalToolNotificationGuard(listener, runtimeScope),
    ...(tool.foreground_yield_ms !== undefined
      ? { yieldMs: clampForegroundYieldMs(tool.foreground_yield_ms) }
      : {}),
  });
}

export function installExternalToolBridge(
  runtime: ListenerRuntime,
  options?: { cancelTimeoutMs?: number },
): void {
  setExternalToolExecutor(async (toolCallId, toolName, input, context) => {
    const registrationKey = context?.tool.registrationKey;
    const connectionId = registrationKey
      ? getConnectionIdsByRegistrationKey(runtime).get(registrationKey)
          ?.controllerId
      : undefined;
    const connection = connectionId
      ? runtime.connections.get(connectionId)
      : undefined;
    if (
      !connection ||
      !isListenerTransportOpen(connection.writer) ||
      runtime.intentionallyClosed
    ) {
      throw new Error(
        "External tool controller is not connected; the tool call was not sent and is safe to retry.",
      );
    }
    const writer = connection.writer;

    const requestId = `external-tool-${crypto.randomUUID()}`;
    const requestKey = connection.cloudRelay
      ? requestId
      : createConnectionRequestKey(connection.id, requestId);
    const toolRuntime = context?.tool.runtime;
    const requestRuntime = toolRuntime?.conversationId
      ? {
          agent_id: toolRuntime.agentId ?? null,
          conversation_id: toolRuntime.conversationId,
        }
      : undefined;
    const conversation = requestRuntime
      ? runtime.conversationRuntimes?.get(
          getConversationRuntimeKey(
            requestRuntime.agent_id,
            requestRuntime.conversation_id,
          ),
        )
      : null;
    const lease = conversation?.turnLifecycle.currentLease;
    const isOwningTurnCurrent =
      conversation && lease
        ? () =>
            conversation.turnLifecycle.isCurrent(lease) && !lease.signal.aborted
        : undefined;
    const request: ExternalToolCallRequestMessage = {
      type: "external_tool_call_request",
      request_id: requestId,
      ...(requestRuntime ? { runtime: requestRuntime } : {}),
      ...(context?.turnStartedAt !== undefined
        ? { turn_started_at: context.turnStartedAt }
        : {}),
      routing_contexts: lease?.routingContexts ?? [],
      tool_call_id: toolCallId,
      tool_name: toolName,
      input,
    };

    const requestFrame = encodeWireJson(request);
    const timeoutMs = context?.tool.timeoutMs ?? EXTERNAL_TOOL_CALL_TIMEOUT_MS;
    let cancellationRequested = false;
    let cancellationTimedOut = false;
    let onAbort: (() => void) | undefined;
    try {
      const result = await new Promise<{
        content: Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        isError: boolean;
      }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          getPendingExternalToolCalls(runtime).delete(requestKey);
          reject(
            new Error(
              `External tool call timed out after ${Math.ceil(timeoutMs / 1_000)}s: ${toolName}. The remote tool may still finish; its outcome is unknown. Check the destination before retrying a write.`,
            ),
          );
        }, timeoutMs);

        getPendingExternalToolCalls(runtime).set(requestKey, {
          connectionId: connection.id,
          isOwningTurnCurrent,
          requestFrame,
          scope: requestRuntime,
          sentOn: writer,
          resolve: (response) => {
            resolve({
              content: [...response.content],
              isError: response.is_error === true,
            });
          },
          reject,
          timeout,
        });

        if (context?.tool.supportsCancellation && context.signal) {
          onAbort = () => {
            const pending =
              getPendingExternalToolCalls(runtime).get(requestKey);
            if (!pending || cancellationRequested) return;
            cancellationRequested = true;
            clearTimeout(pending.timeout);
            pending.requestFrame = JSON.stringify({
              type: "external_tool_call_cancel",
              request_id: requestId,
              reason: "aborted",
            } satisfies ExternalToolCallCancelMessage);
            pending.timeout = setTimeout(() => {
              cancellationTimedOut = true;
              getPendingExternalToolCalls(runtime).delete(requestKey);
              reject(new Error("External tool cancellation timed out"));
            }, options?.cancelTimeoutMs ?? 30_000);
            try {
              if (
                !sendWirePayload(
                  connection.writer,
                  pending.requestFrame,
                  "external_tool_call_cancel",
                  { scope: pending.scope },
                ).accepted
              )
                throw new Error(
                  "External tool cancellation could not be delivered",
                );
              pending.sentOn = connection.writer;
              if (
                context.signal?.reason === EXTERNAL_TOOL_FOREGROUND_INTERRUPTED
              ) {
                clearTimeout(pending.timeout);
                getPendingExternalToolCalls(runtime).delete(requestKey);
                reject(new Error("cancelled"));
              }
            } catch (error) {
              clearTimeout(pending.timeout);
              getPendingExternalToolCalls(runtime).delete(requestKey);
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          };
          context.signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          if (
            !sendWirePayload(writer, requestFrame, request.type, {
              scope: requestRuntime,
              canSend: () =>
                runtime.pendingExternalToolCalls.has(requestKey) &&
                (!isOwningTurnCurrent || isOwningTurnCurrent()),
            }).accepted
          )
            throw new Error("External tool call could not be delivered");
          if (context?.signal?.aborted) onAbort?.();
        } catch (error) {
          clearTimeout(timeout);
          getPendingExternalToolCalls(runtime).delete(requestKey);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });

      return result;
    } catch (error) {
      if (
        cancellationTimedOut ||
        (cancellationRequested &&
          error instanceof Error &&
          error.message === "cancelled")
      ) {
        return {
          content: [
            {
              type: "text",
              text: cancellationTimedOut
                ? "Cancellation was not confirmed; the remote tool may still finish."
                : "cancelled",
            },
          ],
          isError: true,
          cancellation: cancellationTimedOut
            ? ("timeout" as const)
            : ("cancelled" as const),
        };
      }
      throw error;
    } finally {
      if (onAbort) context?.signal?.removeEventListener("abort", onAbort);
    }
  });
}

export function isRemoteExternalTool(
  toolName: string,
  contextId: string | null,
): boolean {
  const context = contextId ? getExecutionContextById(contextId) : undefined;
  const external = context?.externalTools.get(toolName);
  return Boolean(
    external && !external.executor && !context?.modTools.has(toolName),
  );
}

export function registerRuntimeExternalTools(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  runtimeScope: RuntimeScope<string | null>,
  groups?: readonly RuntimeStartExternalToolsGroup[],
  toolPolicy?: RuntimeToolPolicy,
  hash?: string,
): void {
  const resolvedGroups = groups ?? [];
  if (resolvedGroups.some((group) => Object.hasOwn(group, "scope_id"))) {
    debugLog("Listen", "Ignoring deprecated external tool scope_id");
  }
  const registeredTools = getRegisteredTools(runtime);
  const runtimeKey = getRuntimeKey(runtimeScope);
  const legacyKey = createConnectionRequestKey(connectionId, runtimeKey);
  const inline = registeredTools.get(runtimeKey);
  if (hash !== undefined && inline?.inputTools?.hash === hash) {
    inline.controllerId = connectionId;
    return;
  }
  const registrationScope = hash === undefined ? legacyKey : runtimeKey;
  const ownerId = hash === undefined ? connectionId : runtimeKey;
  const controllers = getConnectionIdsByRegistrationKey(runtime);
  const remove = (key: string) => {
    const registration = registeredTools.get(key);
    if (!registration) return;
    unregisterExternalTools(registration.tools);
    for (const tool of registration.tools)
      if (tool.registrationKey) controllers.delete(tool.registrationKey);
    registeredTools.delete(key);
  };
  remove(legacyKey);
  if (hash !== undefined || inline?.controllerId === connectionId)
    remove(runtimeKey);

  const tools = resolvedGroups.flatMap((group) =>
    group.tools.map((tool) =>
      Object.assign(
        toExternalToolDefinition(runtime, tool, ownerId, runtimeScope),
        {
          supportsCancellation:
            group.capabilities?.external_tool_call_cancel === true,
        },
      ),
    ),
  );
  registerExternalTools(tools);
  if (tools.length || toolPolicy !== undefined || hash !== undefined) {
    const registration = {
      connectionId: ownerId,
      controllerId: connectionId,
      runtimeKey,
      tools,
      toolPolicy,
      inputTools:
        hash === undefined
          ? undefined
          : { hash, tools: resolvedGroups.flatMap((group) => group.tools) },
      sequence: ++nextRegistrationSequence,
    };
    registeredTools.set(registrationScope, registration);
    for (const tool of tools)
      if (tool.registrationKey)
        controllers.set(tool.registrationKey, registration);
  }
}

export function getInputExternalTools(
  runtime: ListenerRuntime,
  scope: RuntimeScope<string | null>,
) {
  return registeredToolsByRuntime.get(runtime)?.get(getRuntimeKey(scope))
    ?.inputTools;
}

export function recordRuntimeSubmittingConnection(
  runtime: ListenerRuntime,
  runtimeScope: RuntimeScope<string | null>,
  connectionId: ListenerConnectionId,
): void {
  const key = getRuntimeKey(runtimeScope);
  getLastSubmittingConnections(runtime).set(key, connectionId);
  const inline = registeredToolsByRuntime.get(runtime)?.get(key);
  if (inline && runtime.connections.get(connectionId)?.cloudRelay)
    inline.controllerId = connectionId;
}

export function resolveRuntimeToolScope(
  runtime: ListenerRuntime,
  scope: RuntimeScope<string | null>,
  parentAgentId?: string,
): RuntimeScope<string | null> {
  if (scope.agent_id !== null || !parentAgentId) return scope;
  const parentScope = {
    agent_id: parentAgentId,
    conversation_id: scope.conversation_id,
  };
  const registrations = registeredToolsByRuntime
    .get(runtime)
    ?.group(`runtime:${getRuntimeKey(parentScope)}`);
  return registrations?.size ? parentScope : scope;
}

export function resolveRuntimeToolOwner(
  runtime: ListenerRuntime,
  runtimeScope: RuntimeScope<string | null>,
  submittingConnectionId?: ListenerConnectionId,
): { connectionId?: ListenerConnectionId; toolPolicy?: RuntimeToolPolicy } {
  const registeredTools = registeredToolsByRuntime.get(runtime);
  const runtimeKey = getRuntimeKey(runtimeScope);
  const registrationFor = (connectionId: ListenerConnectionId) =>
    registeredTools?.get(createConnectionRequestKey(connectionId, runtimeKey));
  const submitterRegistration =
    submittingConnectionId !== undefined
      ? registrationFor(submittingConnectionId)
      : undefined;
  if (submittingConnectionId !== undefined && submitterRegistration) {
    const toolPolicy = submitterRegistration.toolPolicy;
    return {
      connectionId: submittingConnectionId,
      ...(toolPolicy ? { toolPolicy } : {}),
    };
  }
  const inline = registeredTools?.get(runtimeKey);
  if (inline) return { connectionId: inline.connectionId };
  const lastSubmitter = lastSubmittingConnectionByRuntime
    .get(runtime)
    ?.get(runtimeKey);
  let owner =
    lastSubmitter !== undefined ? registrationFor(lastSubmitter) : undefined;
  if (!owner) {
    for (const registration of registeredTools
      ?.group(`runtime:${runtimeKey}`)
      .values() ?? []) {
      if (
        registration.runtimeKey === runtimeKey &&
        (!owner || registration.sequence > owner.sequence)
      ) {
        owner = registration;
      }
    }
  }
  if (!owner) {
    return submittingConnectionId !== undefined
      ? { connectionId: submittingConnectionId }
      : {};
  }
  return {
    connectionId: owner.connectionId,
    ...(owner.toolPolicy ? { toolPolicy: owner.toolPolicy } : {}),
  };
}

export function resolveRuntimeToolContextOptions(
  runtime: ListenerRuntime,
  scope: RuntimeScope<string | null>,
  connectionId?: ListenerConnectionId,
  overrides: TurnToolSelection = {},
) {
  const owner = resolveRuntimeToolOwner(runtime, scope, connectionId);
  const toolPolicy =
    runtime.conversationRuntimes?.get(
      getConversationRuntimeKey(scope.agent_id, scope.conversation_id),
    )?.inputRuntimeSettings?.tool_policy ?? owner.toolPolicy;
  const selection = resolveTurnToolSelection(overrides, toolPolicy);
  return {
    externalToolOwnerConnectionId: owner.connectionId,
    externalToolAgentId: scope.agent_id,
    clientToolset: selection.clientToolset,
    clientToolAllowlist: selection.clientToolAllowlist,
    ...(selection.excludeInteractiveTools
      ? { exclude: [...INTERACTIVE_USER_INPUT_TOOL_NAMES] }
      : {}),
    foregroundYieldMs: toolPolicy?.foreground_yield_ms,
  };
}

export function updateRuntimeExternalTools(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  updates: readonly RuntimeExternalToolsUpdateGroup[],
): void {
  for (const update of updates) {
    for (const runtimeScope of update.runtimes) {
      const conversation = runtime.conversationRuntimes?.get(
        getConversationRuntimeKey(
          runtimeScope.agent_id,
          runtimeScope.conversation_id,
        ),
      );
      if (conversation?.inputRuntimeSettings?.tool_policy) {
        const { tool_policy: _removed, ...rest } =
          conversation.inputRuntimeSettings;
        conversation.inputRuntimeSettings =
          Object.keys(rest).length > 0 ? rest : undefined;
      }
      registerRuntimeExternalTools(
        runtime,
        connectionId,
        runtimeScope,
        update.external_tools,
        update.tool_policy,
      );
    }
  }
}

export function handleExternalToolCallResponseCommand(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  command: ExternalToolCallResponseCommand,
): boolean {
  const requestKey = runtime.connections.get(connectionId)?.cloudRelay
    ? command.request_id
    : createConnectionRequestKey(connectionId, command.request_id);
  const pending = getPendingExternalToolCalls(runtime).get(requestKey);
  if (!pending) {
    return false;
  }

  clearTimeout(pending.timeout);
  getPendingExternalToolCalls(runtime).delete(requestKey);

  if (command.error !== undefined) {
    pending.reject(new Error(command.error));
    return true;
  }

  if (command.result === undefined) {
    pending.reject(new Error("External tool response missing result"));
    return true;
  }

  pending.resolve(command.result);
  return true;
}

export function resendPendingExternalToolCallsForConnection(
  runtime: ListenerRuntime,
  connection: Pick<ListenerConnectionState, "id" | "writer">,
): void {
  const pendingExternalToolCalls = getPendingExternalToolCalls(runtime);
  for (const [requestKey, pending] of pendingExternalToolCalls.group(
    connection.id,
  )) {
    if (
      pending.connectionId !== connection.id ||
      pending.sentOn === connection.writer
    ) {
      continue;
    }
    try {
      if (pending.isOwningTurnCurrent && !pending.isOwningTurnCurrent()) {
        throw new Error(
          "External tool call was not resent because its owning turn is no longer active.",
        );
      }
      if (
        !sendWirePayload(
          connection.writer,
          pending.requestFrame,
          "external_tool_call",
          {
            scope: pending.scope,
            canSend: () =>
              pendingExternalToolCalls.has(requestKey) &&
              (!pending.isOwningTurnCurrent || pending.isOwningTurnCurrent()),
          },
        ).accepted
      )
        throw new Error("External tool call could not be resent");
      pending.sentOn = connection.writer;
    } catch (error) {
      clearTimeout(pending.timeout);
      pendingExternalToolCalls.delete(requestKey);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

export function rejectPendingExternalToolCallsForConnection(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  reason: string,
): void {
  const pendingExternalToolCalls = getPendingExternalToolCalls(runtime);
  for (const [requestKey, pending] of pendingExternalToolCalls.group(
    connectionId,
  )) {
    if (pending.connectionId !== connectionId) {
      continue;
    }
    clearTimeout(pending.timeout);
    pendingExternalToolCalls.delete(requestKey);
    pending.reject(new Error(reason));
  }

  const lastSubmitters = lastSubmittingConnectionByRuntime.get(runtime);
  for (const runtimeKey of lastSubmitters?.group(connectionId).keys() ?? []) {
    lastSubmitters?.delete(runtimeKey);
  }
  const registeredTools = registeredToolsByRuntime.get(runtime);
  if (!registeredTools) {
    return;
  }
  const controllers = getConnectionIdsByRegistrationKey(runtime);
  for (const [registrationScope, registration] of registeredTools.group(
    `connection:${connectionId}`,
  )) {
    if (registration.inputTools !== undefined) continue;
    unregisterExternalTools(registration.tools);
    registeredTools.delete(registrationScope);
    for (const tool of registration.tools) {
      if (tool.registrationKey) {
        controllers.delete(tool.registrationKey);
      }
    }
  }
}

export function rejectPendingExternalToolCalls(
  runtime: ListenerRuntime,
  reason: string,
): void {
  const pendingExternalToolCalls = getPendingExternalToolCalls(runtime);
  for (const [requestId, pending] of pendingExternalToolCalls) {
    clearTimeout(pending.timeout);
    pendingExternalToolCalls.delete(requestId);
    pending.reject(new Error(reason));
  }

  const registeredTools = registeredToolsByRuntime.get(runtime);
  if (registeredTools) {
    for (const registration of registeredTools.values()) {
      unregisterExternalTools(registration.tools);
    }
    registeredToolsByRuntime.delete(runtime);
  }
  connectionIdByRegistrationKey.delete(runtime);
  lastSubmittingConnectionByRuntime.delete(runtime);
}
