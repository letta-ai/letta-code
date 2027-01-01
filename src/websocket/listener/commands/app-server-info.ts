import type WebSocket from "ws";
import { isLocalBackendEnabled } from "@/backend";
import {
  APP_SERVER_PROTOCOL_VERSION,
  type AppServerInfoCommand,
  type AppServerInfoResponseMessage,
} from "@/types/app-server-info";
import { getVersion } from "@/version";
import {
  supportsTurnRecoveryOwner,
  usesSyncTurnRecovery,
} from "@/websocket/listener/identity";
import { getActiveRuntime } from "@/websocket/listener/runtime";

export interface AppServerInfoCommandContext {
  socket: WebSocket;
  safeSocketSend: (
    socket: WebSocket,
    payload: unknown,
    errorType: string,
    context: string,
  ) => boolean;
}

export function buildAppServerInfoResponse(
  command: AppServerInfoCommand,
  options: { backend: "local" | "api"; version: string },
): AppServerInfoResponseMessage {
  return {
    type: "app_server_info_response",
    request_id: command.request_id,
    success: true,
    backend: options.backend,
    letta_code_version: options.version,
    protocol_version: APP_SERVER_PROTOCOL_VERSION,
    capabilities: {
      agent_management: true,
      conversation_management: true,
      memory_management: true,
      runtime_start: true,
      agent_free_conversations: true,
      launch_subagent: true,
      launch_subagent_notify_caller: true,
      subagent_message: true,
      subagent_message_persist_status: true,
      runtime_workspace_sandbox: true,
      runtime_external_tools_update: true,
      input_external_tools: true,
      ...(supportsTurnRecoveryOwner(getActiveRuntime()) && {
        turn_recovery_owner: true,
      }),
      ...(usesSyncTurnRecovery(getActiveRuntime()) && {
        sync_turn_recovery: true,
      }),
      runtime_tool_policy: true,
      runtime_tool_policy_foreground_yield: true,
      external_tool_foreground_yield: true,
      external_tool_parallel_safe: true,
      structured_outputs: options.backend === "api",
      write_file_base64: true,
      split_channels: false,
    },
  };
}

export function getAppServerInfoResponse(
  requestId: string,
): AppServerInfoResponseMessage {
  return buildAppServerInfoResponse(
    { type: "app_server_info", request_id: requestId },
    {
      backend: isLocalBackendEnabled() ? "local" : "api",
      version: getVersion(),
    },
  );
}

export function handleAppServerInfoCommand(
  command: AppServerInfoCommand,
  context: AppServerInfoCommandContext,
): void {
  context.safeSocketSend(
    context.socket,
    getAppServerInfoResponse(command.request_id),
    "listener_app_server_info_send_failed",
    "listener_app_server_info",
  );
}
