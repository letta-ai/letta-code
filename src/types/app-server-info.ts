export const APP_SERVER_PROTOCOL_VERSION = 1;

export interface AppServerInfoCommand {
  type: "app_server_info";
  request_id: string;
}

export interface AppServerInfoResponseMessage {
  type: "app_server_info_response";
  request_id: string;
  success: true;
  backend: "local" | "api";
  letta_code_version: string;
  protocol_version: number;
  process_boot_id?: string;
  capabilities: {
    agent_management: boolean;
    conversation_management: boolean;
    memory_management: boolean;
    runtime_start: boolean;
    agent_free_conversations?: boolean;
    launch_subagent?: boolean;
    launch_subagent_notify_caller?: boolean;
    subagent_message?: boolean;
    subagent_message_persist_status?: boolean;
    runtime_workspace_sandbox?: boolean;
    runtime_external_tools_update?: boolean;
    input_external_tools?: boolean;
    input_batch?: boolean;
    sync_turn_recovery?: boolean;
    turn_recovery_owner?: boolean;
    runtime_tool_policy?: boolean;
    runtime_tool_policy_foreground_yield?: boolean;
    external_tool_foreground_yield?: boolean;
    external_tool_parallel_safe?: boolean;
    structured_outputs?: boolean;
    write_file_base64?: boolean;
    split_channels: boolean;
  };
}

export function isAppServerInfoResponseMessage(
  message: unknown,
): message is AppServerInfoResponseMessage {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }

  const candidate = message as Record<string, unknown>;
  const capabilities = candidate.capabilities;
  if (
    !capabilities ||
    typeof capabilities !== "object" ||
    Array.isArray(capabilities)
  ) {
    return false;
  }

  const capabilityRecord = capabilities as Record<string, unknown>;
  return (
    candidate.type === "app_server_info_response" &&
    typeof candidate.request_id === "string" &&
    candidate.request_id.length > 0 &&
    candidate.success === true &&
    (candidate.backend === "local" || candidate.backend === "api") &&
    typeof candidate.letta_code_version === "string" &&
    (candidate.process_boot_id === undefined ||
      (typeof candidate.process_boot_id === "string" &&
        candidate.process_boot_id.length > 0)) &&
    (capabilityRecord.input_batch === undefined ||
      typeof capabilityRecord.input_batch === "boolean") &&
    typeof candidate.protocol_version === "number" &&
    Number.isInteger(candidate.protocol_version) &&
    typeof capabilityRecord.agent_management === "boolean" &&
    typeof capabilityRecord.conversation_management === "boolean" &&
    typeof capabilityRecord.memory_management === "boolean" &&
    typeof capabilityRecord.runtime_start === "boolean" &&
    (capabilityRecord.agent_free_conversations === undefined ||
      typeof capabilityRecord.agent_free_conversations === "boolean") &&
    (capabilityRecord.launch_subagent === undefined ||
      typeof capabilityRecord.launch_subagent === "boolean") &&
    (capabilityRecord.launch_subagent_notify_caller === undefined ||
      typeof capabilityRecord.launch_subagent_notify_caller === "boolean") &&
    (capabilityRecord.subagent_message === undefined ||
      typeof capabilityRecord.subagent_message === "boolean") &&
    (capabilityRecord.subagent_message_persist_status === undefined ||
      typeof capabilityRecord.subagent_message_persist_status === "boolean") &&
    (capabilityRecord.runtime_workspace_sandbox === undefined ||
      typeof capabilityRecord.runtime_workspace_sandbox === "boolean") &&
    (capabilityRecord.turn_recovery_owner === undefined ||
      typeof capabilityRecord.turn_recovery_owner === "boolean") &&
    (capabilityRecord.sync_turn_recovery === undefined ||
      typeof capabilityRecord.sync_turn_recovery === "boolean") &&
    (capabilityRecord.input_external_tools === undefined ||
      typeof capabilityRecord.input_external_tools === "boolean") &&
    (capabilityRecord.runtime_external_tools_update === undefined ||
      typeof capabilityRecord.runtime_external_tools_update === "boolean") &&
    (capabilityRecord.external_tool_parallel_safe === undefined ||
      typeof capabilityRecord.external_tool_parallel_safe === "boolean") &&
    (capabilityRecord.structured_outputs === undefined ||
      typeof capabilityRecord.structured_outputs === "boolean") &&
    (capabilityRecord.write_file_base64 === undefined ||
      typeof capabilityRecord.write_file_base64 === "boolean") &&
    typeof capabilityRecord.split_channels === "boolean"
  );
}
