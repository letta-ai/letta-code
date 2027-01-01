import type WebSocket from "ws";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getLocalChannelTeleportError } from "@/channels/teleport-guard";
import { getStoredClientPreferences } from "@/tools/client-preferences";
import type {
  TeleportContinuation,
  TeleportFailedCommand,
  TeleportProbeCommand,
  TeleportReadyMessage,
  TeleportRequestCommand,
} from "@/types/protocol_v2";
import {
  buildTeleportFailureMessages,
  emitTeleportFailedAck,
} from "@/websocket/listener/teleport-failed-ack";
import {
  findPendingTeleportForRuntime,
  getPendingTeleports,
  pendingTeleportKey,
} from "./pending-teleports";

export {
  clearPriorReadyTeleports,
  isRuntimeTeleportPending,
} from "./pending-teleports";

import { toListenerConnection } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  commitInputDisposition,
  reserveInputDisposition,
  teleportInputIdentity,
} from "./input-disposition";
import { rollbackInputDisposition } from "./input-disposition-rollback";
import { getOrCreateConversationPermissionModeStateRef } from "./permission-mode";
import { emitProtocolV2Message } from "./protocol-outbound";

import { emitLoopErrorNotice } from "./recoverable-notices";
import { getConversationRuntime } from "./runtime";
import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { TurnFinishTransition } from "./turn-lifecycle";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerConnectionId,
  ListenerRuntime,
  PendingTeleport,
  StartListenerOptions,
} from "./types";

type SafeSocketSend = (
  socket: WebSocket,
  payload: unknown,
  errorType: string,
  context: string,
) => boolean;

const TELEPORT_RECOVERY_TTL_MS = 5 * 60_000;
const INBOUND_TELEPORT_CONTINUE_TTL_MS = 60_000;
export function expectInboundTeleport(
  runtime: ConversationRuntime,
  teleportId: string,
): void {
  runtime.expectedTeleportId = teleportId;
  runtime.expectedTeleportExpiresAt =
    Date.now() + INBOUND_TELEPORT_CONTINUE_TTL_MS;
}
export function isInboundTeleportExpected(
  runtime: ConversationRuntime,
): boolean {
  if (runtime.expectedTeleportId === null) return false;
  if (
    runtime.expectedTeleportExpiresAt !== null &&
    runtime.expectedTeleportExpiresAt <= Date.now()
  ) {
    clearExpectedInboundTeleport(runtime);
    return false;
  }
  return true;
}
export function clearExpectedInboundTeleport(
  runtime: ConversationRuntime,
): void {
  runtime.expectedTeleportId = null;
  runtime.expectedTeleportExpiresAt = null;
}
export function buildTeleportContinuationMessages(params: {
  teleportId: string;
  approvals?: TeleportContinuation["approvals"];
}): IncomingMessage["messages"] {
  const messages: IncomingMessage["messages"] = [];
  if (params.approvals?.length) {
    messages.push({
      type: "approval",
      approvals: params.approvals,
      otid: params.teleportId,
    });
  }
  messages.push({
    role: "user",
    content:
      "<system-reminder>Teleportation to this environment is complete. Continue the existing task from this environment now.</system-reminder>",
    otid: `${params.teleportId}:continue`,
  });
  return messages;
}
function hasAcceptedInputsWaiting(
  runtime: ConversationRuntime,
  includeQueuePump: boolean,
): boolean {
  return (
    runtime.queueRuntime.length > 0 ||
    runtime.pendingTurns > 0 ||
    runtime.queuedMessagesByItemId.size > 0 ||
    (includeQueuePump &&
      (runtime.queuePumpActive || runtime.queuePumpScheduled))
  );
}

function sendTeleportReady(
  runtime: ListenerRuntime,
  pending: PendingTeleport,
  input: { success: boolean; error?: string },
): boolean {
  const connection = runtime.connections.get(pending.connectionId);
  if (!connection || !isListenerTransportOpen(connection.writer)) return false;

  const mode = getOrCreateConversationPermissionModeStateRef(
    runtime,
    pending.agentId,
    pending.conversationId,
  ).mode;
  const message: TeleportReadyMessage = {
    type: "teleport_ready",
    client_preferences: getStoredClientPreferences(
      pending.agentId,
      pending.conversationId,
    ),
    teleport_id: pending.teleportId,
    runtime: {
      agent_id: pending.agentId,
      conversation_id: pending.conversationId,
    },
    success: input.success,
    active_turn: pending.activeTurn,
    mode,
    ...(pending.continuation ? { continuation: pending.continuation } : {}),
    ...(input.error ? { error: input.error } : {}),
  };
  emitProtocolV2Message(
    connection.writer,
    runtime,
    message,
    message.runtime,
    toListenerConnection(pending.connectionId),
    true,
    {
      claim: () =>
        runtime.connections.get(pending.connectionId) === connection &&
        !connection.cancellation.signal.aborted &&
        runtime.pendingTeleports?.get(
          pendingTeleportKey(
            pending.agentId,
            pending.conversationId,
            pending.teleportId,
          ),
        ) === pending,
    },
  );
  return true;
}

function retainTeleportForRecovery(
  runtime: ListenerRuntime,
  pending: PendingTeleport,
): void {
  const key = pendingTeleportKey(
    pending.agentId,
    pending.conversationId,
    pending.teleportId,
  );
  const timeout = setTimeout(() => {
    const current = runtime.pendingTeleports?.get(key);
    if (current === pending) {
      runtime.pendingTeleports?.delete(key);
    }
  }, TELEPORT_RECOVERY_TTL_MS);
  timeout.unref?.();
}
export function handleTeleportProbe(
  command: TeleportProbeCommand,
  socket: WebSocket,
  safeSocketSend: SafeSocketSend,
): void {
  safeSocketSend(
    socket,
    {
      type: "teleport_probe_response",
      request_id: command.request_id,
      runtime: command.runtime,
      supported: resolveBackendMode() === "api",
      drains_accepted_inputs: true,
      idempotent_continuation: true,
      transfers_terminal_consumers: true,
    },
    "teleport_probe_response",
    "teleport_probe",
  );
}
export function handleTeleportRequest(params: {
  listener: ListenerRuntime;
  command: TeleportRequestCommand;
  connectionId: ListenerConnectionId;
}): void {
  const { listener, command, connectionId } = params;
  const pendingTeleports = getPendingTeleports(listener);
  const key = pendingTeleportKey(
    command.runtime.agent_id,
    command.runtime.conversation_id,
    command.teleport_id,
  );
  const existing = pendingTeleports.get(key);
  if (existing) {
    existing.connectionId = connectionId;
    if (existing.readyAt !== undefined) {
      sendTeleportReady(listener, existing, {
        success: existing.error === undefined,
        error: existing.error,
      });
    }
    return;
  }

  const pending: PendingTeleport = {
    teleportId: command.teleport_id,
    connectionId,
    agentId: command.runtime.agent_id,
    conversationId: command.runtime.conversation_id,
    requestedAt: Date.now(),
    drainAcceptedInputs: false,
    activeTurn: false,
  };
  const channelError = getLocalChannelTeleportError(pending);
  if (channelError) {
    pending.readyAt = Date.now();
    pending.error = channelError;
    pendingTeleports.set(key, pending);
    sendTeleportReady(listener, pending, {
      success: false,
      error: channelError,
    });
    retainTeleportForRecovery(listener, pending);
    return;
  }
  const conflicting = findPendingTeleportForRuntime(
    listener,
    pending.agentId,
    pending.conversationId,
  );
  if (conflicting) {
    pendingTeleports.set(key, pending);
    pending.readyAt = Date.now();
    pending.error = "Conversation already has a teleport pending";
    sendTeleportReady(listener, pending, {
      success: false,
      error: pending.error,
    });
    retainTeleportForRecovery(listener, pending);
    return;
  }

  pendingTeleports.set(key, pending);
  const conversationRuntime = getOrCreateScopedRuntime(
    listener,
    pending.agentId,
    pending.conversationId,
  );
  pending.drainAcceptedInputs = hasAcceptedInputsWaiting(
    conversationRuntime,
    !conversationRuntime.isProcessing,
  );
  if (!conversationRuntime.isProcessing && !pending.drainAcceptedInputs) {
    const connection = listener.connections.get(pending.connectionId);
    if (!connection || !isListenerTransportOpen(connection.writer)) {
      pendingTeleports.delete(key);
      return;
    }
    if (emitClaimedTeleportReady(listener, pending)) {
      pending.readyAt = Date.now();
    }
  }
}

export function claimPendingTeleportAtBoundary(params: {
  listener: ListenerRuntime;
  agentId: string;
  conversationId: string;
  activeTurn: boolean;
  continuation?: TeleportContinuation;
  drainedOnly?: boolean;
}): PendingTeleport | null {
  const pending = findPendingTeleportForRuntime(
    params.listener,
    params.agentId,
    params.conversationId,
  );
  if (!pending || (params.drainedOnly && !pending.drainAcceptedInputs))
    return null;
  if (pending.drainAcceptedInputs) {
    if (params.activeTurn) return null;
    const runtime = getConversationRuntime(
      params.listener,
      params.agentId,
      params.conversationId,
    );
    if (runtime && hasAcceptedInputsWaiting(runtime, false)) return null;
  }
  const connection = params.listener.connections.get(pending.connectionId);
  if (!connection || !isListenerTransportOpen(connection.writer)) {
    params.listener.pendingTeleports?.delete(
      pendingTeleportKey(
        pending.agentId,
        pending.conversationId,
        pending.teleportId,
      ),
    );
    return null;
  }
  pending.activeTurn = params.activeTurn;
  pending.continuation = params.continuation;
  return pending;
}

export function emitClaimedTeleportReady(
  listener: ListenerRuntime,
  pending: PendingTeleport,
): boolean {
  const sent = sendTeleportReady(listener, pending, { success: true });
  if (sent) {
    pending.readyAt = Date.now();
    retainTeleportForRecovery(listener, pending);
  }
  return sent;
}

export function finalizeClaimedTeleport<T extends { finished: boolean }>(
  runtime: ListenerRuntime,
  pending: PendingTeleport,
  commitTerminal: () => T,
  canCommit: () => boolean = () => true,
): T {
  const transition = commitTerminal();
  if (
    transition.finished &&
    canCommit() &&
    emitClaimedTeleportReady(runtime, pending)
  ) {
    pending.readyAt = pending.readyAt ?? Date.now();
  }
  return transition;
}

export function finishClaimedTeleport(
  runtime: ConversationRuntime,
  pending: PendingTeleport,
  commit: (options: {
    stopReason: import("@/types/protocol_v2").StopReasonType;
    agentId: string;
    conversationId: string;
    teleportHandoff?: PendingTeleport;
  }) => TurnFinishTransition,
  options: {
    stopReason?: import("@/types/protocol_v2").StopReasonType;
    canCommit?: () => boolean;
  } = {},
): TurnFinishTransition {
  const key = pendingTeleportKey(
    pending.agentId,
    pending.conversationId,
    pending.teleportId,
  );
  const isCurrent = () =>
    runtime.listener.pendingTeleports?.get(key) === pending &&
    (options.canCommit?.() ?? true);
  return finalizeClaimedTeleport(
    runtime.listener,
    pending,
    () =>
      commit({
        agentId: pending.agentId,
        conversationId: pending.conversationId,
        stopReason: options.stopReason ?? "cancelled",
        teleportHandoff: pending.activeTurn ? pending : undefined,
      }),
    isCurrent,
  );
}

function findFailedTeleport(params: {
  listener: ListenerRuntime;
  teleportId: string;
  agentId: string;
  conversationId: string;
  connectionId: ListenerConnectionId;
}): PendingTeleport | null {
  const key = pendingTeleportKey(
    params.agentId,
    params.conversationId,
    params.teleportId,
  );
  const pending = params.listener.pendingTeleports?.get(key);
  if (!pending) return null;
  pending.connectionId = params.connectionId;
  return pending;
}

type FailedTeleportParams = {
  listener: ListenerRuntime;
  command: TeleportFailedCommand;
  socket: ListenerTransport;
  connectionId: ListenerConnectionId;
  onStatusChange?: StartListenerOptions["onStatusChange"];
  getOrCreateScopedRuntime: (
    listener: ListenerRuntime,
    agentId?: string | null,
    conversationId?: string | null,
  ) => ConversationRuntime;
  runDetachedListenerTask: (
    commandName: string,
    task: () => Promise<void>,
  ) => void;
  processIncomingMessage: (
    msg: IncomingMessage,
    socket: ListenerTransport,
    runtime: ConversationRuntime,
    onStatusChange?: StartListenerOptions["onStatusChange"],
    connectionId?: string,
    dequeuedBatchId?: string,
  ) => Promise<void>;
};
export function handleTeleportFailure(
  params: FailedTeleportParams,
): void | Promise<void> {
  const runtime = params.getOrCreateScopedRuntime(
    params.listener,
    params.command.runtime.agent_id,
    params.command.runtime.conversation_id,
  );
  const identity = teleportInputIdentity(params.command.teleport_id);
  const pending = findFailedTeleport({
    listener: params.listener,
    teleportId: params.command.teleport_id,
    agentId: params.command.runtime.agent_id,
    conversationId: params.command.runtime.conversation_id,
    connectionId: params.connectionId,
  });
  if (!pending) {
    const admission = reserveInputDisposition(runtime, identity);
    if (admission.kind === "duplicate") return emitTeleportFailedAck(params);
    if (admission.kind === "reserved")
      rollbackInputDisposition(runtime, admission.reservation);
    return;
  }
  if (pending.error) return;
  const incoming: IncomingMessage = {
    type: "message",
    connectionId: params.connectionId,
    agentId: pending.agentId,
    conversationId: pending.conversationId,
    messages: buildTeleportFailureMessages({
      teleportId: params.command.teleport_id,
      error: params.command.error,
      approvals: pending.continuation?.approvals,
    }),
    inputIdentities: [identity],
    terminalConsumerIds: pending.continuation?.terminal_consumer_ids,
  };
  const admission = reserveInputDisposition(runtime, identity);
  if (admission.kind === "full") return;
  if (admission.kind === "duplicate") {
    params.listener.pendingTeleports?.delete(
      pendingTeleportKey(
        pending.agentId,
        pending.conversationId,
        pending.teleportId,
      ),
    );
    return emitTeleportFailedAck(params);
  }
  const reservation =
    admission.kind === "reserved" ? admission.reservation : undefined;
  const committed = commitInputDisposition(runtime, reservation, "started", {
    incoming,
  });
  if (!committed) {
    rollbackInputDisposition(runtime, reservation);
    return;
  }
  const directBatchId = `batch-teleport-failed-${crypto.randomUUID()}`;
  runtime.dequeuedInputIdentitiesByBatchId.set(directBatchId, [identity]);
  params.listener.pendingTeleports?.delete(
    pendingTeleportKey(
      pending.agentId,
      pending.conversationId,
      pending.teleportId,
    ),
  );
  emitTeleportFailedAck(params);
  emitLoopErrorNotice(params.socket, runtime, {
    message: `Teleport failed: ${params.command.error}`,
    stopReason: "error",
    isTerminal: false,
    agentId: pending.agentId,
    conversationId: pending.conversationId,
  });
  params.runDetachedListenerTask("teleport_failed", async () => {
    try {
      await params.processIncomingMessage(
        incoming,
        params.socket,
        runtime,
        params.onStatusChange,
        params.connectionId,
        directBatchId,
      );
    } finally {
      runtime.dequeuedInputIdentitiesByBatchId.delete(directBatchId);
    }
  });
}
