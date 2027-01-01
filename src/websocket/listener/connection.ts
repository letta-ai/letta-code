import WebSocket from "ws";
import { rebindBrowserDeviceMcpOAuthOperationsToSocket } from "./commands/browser-device-mcp-oauth";
import { connectionOwners, moveOwnedQueueItems } from "./connection-owners";
import {
  bindOutboundOrder,
  getOutboundOwner,
  unbindOutboundOrder,
} from "./outbound-order";
import { closeOutboundTransportQueue } from "./outbound-wire";
import { getConversationRuntimeKey } from "./runtime";
import { reserveStartupIngressOwner } from "./startup-lineage";
import {
  isListenerTransportOpen,
  type ListenerTransport,
  type RuntimeTransport,
} from "./transport";
import type {
  ListenerConnectionId,
  ListenerConnectionState,
  ListenerMessageRouting,
  ListenerRuntime,
  StartListenerOptions,
  StartupIngressOwner,
} from "./types";

export const TO_SUBSCRIBERS = {
  type: "ToSubscribers",
} as const satisfies ListenerMessageRouting;

export const BROADCAST = {
  type: "Broadcast",
} as const satisfies ListenerMessageRouting;

export function toListenerConnection(
  connectionId: ListenerConnectionId,
): ListenerMessageRouting {
  return { type: "ToConnection", connectionId };
}

type ListenerConnectionResumeState = {
  ordinal: number;
  subscriptions: Set<string>;
  eventSeqCounter: number;
};

const resumeStateByRuntime = new WeakMap<
  ListenerRuntime,
  Map<ListenerConnectionId, ListenerConnectionResumeState>
>();

function getResumeStates(
  runtime: ListenerRuntime,
): Map<ListenerConnectionId, ListenerConnectionResumeState> {
  let states = resumeStateByRuntime.get(runtime);
  if (!states) {
    states = new Map();
    resumeStateByRuntime.set(runtime, states);
  }
  return states;
}

const resumedConnections = new WeakSet<ListenerConnectionState>();

export function reconnectingListenerOrdinal(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
): number | undefined {
  const connection = runtime.connections.get(connectionId);
  if (!connection)
    return resumeStateByRuntime.get(runtime)?.get(connectionId)?.ordinal;
  return !connection.initialized && resumedConnections.has(connection)
    ? connection.ordinal
    : undefined;
}

export function inlineToolOwner(
  runtime: ListenerRuntime,
  connectionId: string | undefined,
): string | undefined {
  if (!connectionId) return;
  const ordinal =
    runtime.connections.get(connectionId)?.ordinal ??
    reconnectingListenerOrdinal(runtime, connectionId);
  return ordinal === undefined ? undefined : `${runtime.sessionId}:${ordinal}`;
}

function socketForTransport(transport: ListenerTransport): WebSocket | null {
  return "kind" in transport ? null : transport;
}

function legacyConnection(
  runtime: ListenerRuntime,
): ListenerConnectionState | null {
  const preferred =
    runtime.connectionId && runtime.connections.get(runtime.connectionId);
  if (preferred && isListenerTransportOpen(preferred.writer)) return preferred;
  let only: ListenerConnectionState | null = null;
  for (const connection of runtime.connections.values()) {
    if (!isListenerTransportOpen(connection.writer)) continue;
    if (only) return null;
    only = connection;
  }
  return only;
}

function refreshLegacySingleConnection(runtime: ListenerRuntime): void {
  const only = legacyConnection(runtime);
  runtime.transport = runtime.processTransport ?? only?.writer ?? null;
  const pending = (socket: WebSocket | null | undefined) =>
    socket != null &&
    socket.readyState <= WebSocket.OPEN &&
    !findListenerConnectionByTransport(runtime, socket);
  const canReplacePending =
    only && (runtime.connectionId == null || only.id === runtime.connectionId);
  if (canReplacePending || !pending(runtime.socket))
    runtime.socket = only ? socketForTransport(only.writer) : null;
  if (canReplacePending || !pending(runtime.streamSocket)) {
    runtime.streamTransport = only?.streamWriter ?? null;
    runtime.streamSocket = only?.streamWriter
      ? socketForTransport(only.streamWriter)
      : null;
  }
}

export function createConnectionRequestKey(
  connectionId: ListenerConnectionId,
  requestId: string,
): string {
  return JSON.stringify([connectionId, requestId]);
}

export function openListenerConnection(params: {
  runtime: ListenerRuntime;
  connectionId: ListenerConnectionId;
  writer: ListenerTransport;
  streamWriter?: ListenerTransport | null;
  cancellation?: AbortController;
  options: StartListenerOptions;
  startupOwner?: StartupIngressOwner;
}): ListenerConnectionState {
  const existing = params.runtime.connections.get(params.connectionId);
  if (existing) {
    throw new Error(`Listener connection already open: ${params.connectionId}`);
  }

  const resumeStates = getResumeStates(params.runtime);
  const resumed = resumeStates.get(params.connectionId);
  resumeStates.delete(params.connectionId);
  let resolveStartupReady!: () => void;
  const startupReady = new Promise<void>((resolve) => {
    resolveStartupReady = resolve;
  });
  const startupOwner =
    params.startupOwner ??
    reserveStartupIngressOwner(params.runtime, {
      connectionId: params.connectionId,
      replacement: params.options.replacement,
      connectionIdCanResume: params.options.connectionIdCanResume,
    });
  const connection: ListenerConnectionState = {
    id: params.connectionId,
    ordinal: resumed?.ordinal ?? params.runtime.nextConnectionOrdinal,
    startupOwner,
    writer: params.writer,
    streamWriter: params.streamWriter ?? null,
    cancellation: params.cancellation ?? new AbortController(),
    initialized: false,
    ingressReady: false,
    startupReady,
    resolveStartupReady,
    subscriptions: resumed?.subscriptions ?? new Set(),
    eventSeqCounter: resumed?.eventSeqCounter ?? 0,
    options: params.options,
  };
  if (resumed) {
    resumedConnections.add(connection);
  } else {
    params.runtime.nextConnectionOrdinal += 1;
  }
  params.runtime.connections.set(connection.id, connection);
  bindOutboundOrder(connection.writer, connection);
  if (connection.streamWriter)
    bindOutboundOrder(connection.streamWriter, connection);
  for (const runtimeKey of connection.subscriptions) {
    let connectionIds =
      params.runtime.connectionIdsByRuntimeKey.get(runtimeKey);
    if (!connectionIds) {
      connectionIds = new Set();
      params.runtime.connectionIdsByRuntimeKey.set(runtimeKey, connectionIds);
    }
    connectionIds.add(connection.id);
  }
  refreshLegacySingleConnection(params.runtime);
  return connection;
}

export async function waitForListenerConnectionStartup(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  expectedWriter: ListenerTransport,
): Promise<boolean> {
  const connection = runtime.connections.get(connectionId);
  if (!connection || connection.writer !== expectedWriter) return false;
  await connection.startupReady;
  return (
    runtime.connections.get(connectionId) === connection &&
    connection.writer === expectedWriter &&
    connection.initialized
  );
}

export function isCurrentInitializedListenerConnection(
  runtime: ListenerRuntime,
  connection: ListenerConnectionState,
): boolean {
  return (
    runtime.connections.get(connection.id) === connection &&
    connection.initialized
  );
}

export function markListenerConnectionInitialized(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  expectedConnection?: ListenerConnectionState,
): void {
  const connection = runtime.connections.get(connectionId);
  if (
    connection &&
    (!expectedConnection || connection === expectedConnection) &&
    !connection.initialized
  ) {
    connection.initialized = true;
    connection.resolveStartupReady();
    const socket = socketForTransport(connection.writer);
    if (socket) {
      rebindBrowserDeviceMcpOAuthOperationsToSocket(
        runtime,
        connection.startupOwner.lineageId,
        socket,
      );
    }
  }
}

export function subscribeListenerConnection(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  scope: { agent_id?: string | null; conversation_id?: string | null },
): boolean {
  const connection = runtime.connections.get(connectionId);
  if (!connection || scope.agent_id === undefined) {
    return false;
  }
  const runtimeKey = getConversationRuntimeKey(
    scope.agent_id,
    scope.conversation_id,
  );
  connection.subscriptions.add(runtimeKey);
  const connectionIds = runtime.connectionIdsByRuntimeKey.get(runtimeKey);
  if (!connectionIds) {
    runtime.connectionIdsByRuntimeKey.set(runtimeKey, new Set([connectionId]));
    const queued =
      runtime.conversationRuntimes.get(runtimeKey)?.queuedMessagesByItemId;
    if (runtime.acceptedInputDispositionLedger?.journal && queued?.size) {
      for (const [id, input] of queued) {
        if (
          !input.connectionId &&
          !input.processOwnedTurn &&
          !input.externalTools &&
          input.durableInputIdentities?.some(
            (identity) => identity.domain === "input",
          )
        ) {
          queued.set(id, { ...input, connectionId });
        }
      }
      runtime.scheduleRestoredQueuePumps?.(runtimeKey);
    }
  } else {
    connectionIds.add(connectionId);
  }
  return true;
}

export function unsubscribeListenerConnection(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
  runtimeKey: string,
): boolean {
  const connection = runtime.connections.get(connectionId);
  if (!connection?.subscriptions.delete(runtimeKey)) {
    return false;
  }
  const connectionIds = runtime.connectionIdsByRuntimeKey.get(runtimeKey);
  connectionIds?.delete(connectionId);
  if (connectionIds?.size === 0) {
    runtime.connectionIdsByRuntimeKey.delete(runtimeKey);
  }
  return true;
}

export function getSubscribedListenerConnections(
  runtime: ListenerRuntime,
  scope: { agent_id?: string | null; conversation_id?: string | null },
): ListenerConnectionState[] {
  if (scope.agent_id === undefined) {
    return [];
  }
  const runtimeKey = getConversationRuntimeKey(
    scope.agent_id,
    scope.conversation_id,
  );
  const connectionIds = runtime.connectionIdsByRuntimeKey.get(runtimeKey);
  if (!connectionIds) {
    return [];
  }
  return [...connectionIds]
    .map((connectionId) => runtime.connections.get(connectionId))
    .filter(
      (connection): connection is ListenerConnectionState =>
        connection?.initialized === true &&
        isListenerTransportOpen(connection.writer),
    )
    .sort((a, b) => a.ordinal - b.ordinal);
}

export function resolveTurnExecutionConnectionId(
  runtime: ListenerRuntime,
  scope: { agent_id?: string | null; conversation_id?: string | null },
  submittingConnectionId?: string,
): string | undefined {
  if (submittingConnectionId) return submittingConnectionId;
  const subscribed = getSubscribedListenerConnections(runtime, scope);
  if (subscribed[0]) return subscribed[0].id;
  if (runtime.connections.size === 1) {
    return runtime.connections.keys().next().value;
  }
  return undefined;
}

export function findListenerConnectionByTransport(
  runtime: ListenerRuntime,
  transport: ListenerTransport,
): ListenerConnectionState | null {
  const connection = getOutboundOwner(transport);
  return connection && runtime.connections.get(connection.id) === connection
    ? connection
    : null;
}

export interface ListenerConnectionTarget {
  connection: ListenerConnectionState | null;
  transport: ListenerTransport;
}

export function resolveListenerConnectionTargets(params: {
  runtime: ListenerRuntime | null;
  origin: ListenerTransport;
  scope: { agent_id?: string | null; conversation_id?: string | null };
  routing: ListenerMessageRouting;
  streamMessage: boolean;
}): ListenerConnectionTarget[] {
  const runtime = params.runtime;
  let connections: Array<ListenerConnectionState | null>;
  switch (params.routing.type) {
    case "ToConnection": {
      const explicitConnection = runtime?.connections.get(
        params.routing.connectionId,
      );
      if (explicitConnection) {
        connections = [explicitConnection];
        break;
      }
      if (
        (runtime?.connections.size ?? 0) === 0 &&
        params.routing.connectionId === (runtime?.connectionId ?? "legacy")
      ) {
        connections = [null];
        break;
      }
      return [];
    }
    case "ToSubscribers": {
      connections = runtime
        ? getSubscribedListenerConnections(runtime, params.scope)
        : [];
      if (connections.length > 0) {
        break;
      }
      if ((runtime?.connections.size ?? 0) === 0) {
        connections = [null];
        break;
      }
      return [];
    }
    case "Broadcast": {
      connections = runtime
        ? [...runtime.connections.values()].filter(
            (connection) =>
              connection.initialized &&
              isListenerTransportOpen(connection.writer),
          )
        : [];
      if (connections.length === 0 && (runtime?.connections.size ?? 0) === 0) {
        connections = [null];
      }
      break;
    }
  }

  return connections.map((connection) => {
    const streamTransport = connection?.streamWriter;
    if (
      params.streamMessage &&
      streamTransport &&
      isListenerTransportOpen(streamTransport)
    ) {
      return { connection, transport: streamTransport };
    }
    const legacyStreamTransport = params.runtime?.streamTransport;
    if (
      !connection &&
      params.streamMessage &&
      legacyStreamTransport &&
      isListenerTransportOpen(legacyStreamTransport)
    ) {
      return { connection, transport: legacyStreamTransport };
    }
    return { connection, transport: connection?.writer ?? params.origin };
  });
}

export function closeListenerConnection(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
): ListenerConnectionState | null {
  getResumeStates(runtime).delete(connectionId);
  const connection = runtime.connections.get(connectionId);
  if (!connection) {
    return null;
  }
  for (const runtimeKey of [...connection.subscriptions]) {
    unsubscribeListenerConnection(runtime, connectionId, runtimeKey);
  }
  runtime.connections.delete(connectionId);
  connection.resolveStartupReady();
  connection.cancellation.abort();
  const { lineageId, generation, handoffEnabled } = connection.startupOwner;
  if (
    !handoffEnabled &&
    runtime.startupGenerationByLineage.get(lineageId) === generation
  ) {
    runtime.startupGenerationByLineage.delete(lineageId);
    runtime.pendingStartupFramesByLineage.delete(lineageId);
  }
  for (const transport of [connection.writer, connection.streamWriter]) {
    if (transport && getOutboundOwner(transport) === connection) {
      unbindOutboundOrder(transport);
      closeOutboundTransportQueue(transport);
    }
  }
  refreshLegacySingleConnection(runtime);
  return connection;
}

export function suspendListenerConnection(
  runtime: ListenerRuntime,
  connectionId: ListenerConnectionId,
): ListenerConnectionState | null {
  const connection = runtime.connections.get(connectionId);
  if (!connection) {
    return null;
  }
  const resumeState: ListenerConnectionResumeState = {
    ordinal: connection.ordinal,
    subscriptions: new Set(connection.subscriptions),
    eventSeqCounter: connection.eventSeqCounter,
  };
  const closed = closeListenerConnection(runtime, connectionId);
  getResumeStates(runtime).set(connectionId, resumeState);
  return closed;
}

export function resumeListenerConnectionIdentity(
  runtime: ListenerRuntime,
  previousId: string,
  nextId: string,
): void {
  const states = getResumeStates(runtime);
  const previous = states.get(previousId);
  states.delete(previousId);
  if (previous) states.set(nextId, previous);
  if (previousId === nextId) return;
  moveOwnedQueueItems(runtime, previousId, nextId);
  for (const conversation of connectionOwners(runtime)
    .active.group(previousId)
    .keys()) {
    conversation.activeConnectionId = nextId;
  }
}

class ProcessRuntimeTransport implements RuntimeTransport {
  readonly kind = "runtime" as const;

  constructor(private readonly runtime: ListenerRuntime) {}

  get bufferedAmount(): number {
    let total = 0;
    for (const connection of this.runtime.connections.values()) {
      total += connection.writer.bufferedAmount;
    }
    return total;
  }

  isOpen(): boolean {
    for (const connection of this.runtime.connections.values()) {
      if (
        connection.initialized &&
        isListenerTransportOpen(connection.writer)
      ) {
        return true;
      }
    }
    return false;
  }

  send(data: string): void {
    throw new Error(
      `Process runtime transport cannot send an implicit message (${data.length} bytes); resolve ToConnection, ToSubscribers, or Broadcast first`,
    );
  }
}

export function getOrCreateProcessTransport(
  runtime: ListenerRuntime,
): ListenerTransport {
  runtime.processTransport ??= new ProcessRuntimeTransport(runtime);
  runtime.transport = runtime.processTransport;
  return runtime.processTransport;
}
