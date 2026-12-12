import type {
  ReadSubagentEventsCommand,
  SubagentMessageCommand,
  SubagentStopCommand,
} from "@/types/subagent-protocol";
import type {
  BrowserDeviceMcpOAuthCancelCommand,
  BrowserDeviceMcpOAuthCommand,
  ExecuteCommandCommand,
  MonitorStopCommand,
  RemoveQueueItemCommand,
} from "@/types/task-control-protocol";
import { isBrowserDeviceMcpOAuthProtocolCommand } from "./browser-device-mcp-oauth-protocol-inbound";
import { isAgentRuntimeScope } from "./protocol-validation";
import {
  isReadSubagentEventsCommand,
  isSubagentMessageCommand,
  isSubagentStopCommand,
} from "./subagent-protocol-inbound";

export function isTaskControlProtocolCommand(
  value: unknown,
): value is
  | BrowserDeviceMcpOAuthCommand
  | BrowserDeviceMcpOAuthCancelCommand
  | ExecuteCommandCommand
  | RemoveQueueItemCommand
  | MonitorStopCommand
  | ReadSubagentEventsCommand
  | SubagentMessageCommand
  | SubagentStopCommand {
  return (
    isBrowserDeviceMcpOAuthProtocolCommand(value) ||
    isExecuteCommandCommand(value) ||
    isRemoveQueueItemCommand(value) ||
    isMonitorStopCommand(value) ||
    isSubagentMessageCommand(value) ||
    isSubagentStopCommand(value) ||
    isReadSubagentEventsCommand(value)
  );
}

export function isExecuteCommandCommand(
  value: unknown,
): value is ExecuteCommandCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<ExecuteCommandCommand>;
  return (
    c.type === "execute_command" &&
    typeof c.command_id === "string" &&
    typeof c.request_id === "string" &&
    isAgentRuntimeScope(c.runtime) &&
    (c.args === undefined || typeof c.args === "string") &&
    (c.hook_change === undefined || c.command_id === "hooks") &&
    (c.statusline_width === undefined ||
      (c.command_id === "statusline" &&
        Number.isSafeInteger(c.statusline_width) &&
        c.statusline_width >= 1 &&
        c.statusline_width <= 1000))
  );
}

export function isRemoveQueueItemCommand(
  value: unknown,
): value is RemoveQueueItemCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<RemoveQueueItemCommand>;
  return (
    c.type === "remove_queue_item" &&
    typeof c.request_id === "string" &&
    isAgentRuntimeScope(c.runtime) &&
    typeof c.item_id === "string"
  );
}

export function isMonitorStopCommand(
  value: unknown,
): value is MonitorStopCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<MonitorStopCommand>;
  return (
    c.type === "monitor_stop" &&
    typeof c.request_id === "string" &&
    c.request_id.length > 0 &&
    isAgentRuntimeScope(c.runtime) &&
    c.runtime.agent_id.length > 0 &&
    c.runtime.conversation_id.length > 0 &&
    (c.runtime.acting_user_id === undefined ||
      typeof c.runtime.acting_user_id === "string") &&
    typeof c.process_id === "string" &&
    c.process_id.length > 0
  );
}
