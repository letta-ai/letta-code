import type {
  TeleportContinuation,
  TeleportFailedAckMessage,
  TeleportFailedCommand,
} from "@/types/teleport-protocol";
import type {
  IncomingMessage,
  ListenerConnectionId,
  ListenerRuntime,
} from "@/websocket/listener/types";
import { toListenerConnection } from "./connection";
import { emitProtocolV2Message } from "./protocol-outbound";
import type { ListenerTransport } from "./transport";

export function emitTeleportFailedAck(params: {
  listener: ListenerRuntime;
  socket: ListenerTransport;
  connectionId: ListenerConnectionId;
  command: TeleportFailedCommand;
}): void {
  if (!params.command.request_id) return;
  const message: TeleportFailedAckMessage = {
    type: "teleport_failed_ack",
    request_id: params.command.request_id,
    teleport_id: params.command.teleport_id,
    runtime: params.command.runtime,
    accepted: true,
  };
  emitProtocolV2Message(
    params.socket,
    params.listener,
    message,
    message.runtime,
    toListenerConnection(params.connectionId),
  );
}

function escapeSystemReminderText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
export function buildTeleportFailureMessages(params: {
  teleportId: string;
  error: string;
  approvals?: NonNullable<TeleportContinuation["approvals"]>;
}): IncomingMessage["messages"] {
  const messages: IncomingMessage["messages"] = [];
  if (params.approvals && params.approvals.length > 0) {
    messages.push({
      type: "approval",
      approvals: params.approvals,
      otid: params.teleportId,
    });
  }
  messages.push({
    role: "user",
    content: `<system-reminder>Teleportation failed.\n\nError: ${escapeSystemReminderText(params.error)}\n\nContinue the existing task from this environment now.</system-reminder>`,
    otid: `${params.teleportId}:failed`,
  });
  return messages;
}
