import type { AppServerInfoCommand } from "@/types/app-server-info";
import type { ConversationForkBody } from "@/types/conversation-fork-protocol";
import type {
  AgentDeleteCommand,
  ConversationDeleteCommand,
  ConversationForkCommand,
} from "@/types/protocol_v2";

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isConversationForkBody(value: unknown): value is ConversationForkBody {
  if (!isObjectRecord(value)) return false;
  return (
    (value.agent_id === undefined ||
      value.agent_id === null ||
      (typeof value.agent_id === "string" && value.agent_id.length > 0)) &&
    (value.hidden === undefined || typeof value.hidden === "boolean") &&
    (value.message_id === undefined ||
      (typeof value.message_id === "string" && value.message_id.length > 0))
  );
}

export function isAppServerInfoCommand(
  value: unknown,
): value is AppServerInfoCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "app_server_info" &&
    typeof value.request_id === "string" &&
    value.request_id.length > 0
  );
}

export function isConversationForkCommand(
  value: unknown,
): value is ConversationForkCommand {
  if (!isObjectRecord(value)) return false;
  return (
    value.type === "conversation_fork" &&
    typeof value.request_id === "string" &&
    typeof value.conversation_id === "string" &&
    (value.body === undefined || isConversationForkBody(value.body))
  );
}

export function isAgentDeleteCommand(
  value: unknown,
): value is AgentDeleteCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as {
    type?: unknown;
    request_id?: unknown;
    agent_id?: unknown;
  };
  return (
    c.type === "agent_delete" &&
    typeof c.request_id === "string" &&
    typeof c.agent_id === "string"
  );
}

export function isConversationDeleteCommand(
  value: unknown,
): value is ConversationDeleteCommand {
  return (
    isObjectRecord(value) &&
    value.type === "conversation_delete" &&
    typeof value.request_id === "string" &&
    value.request_id.trim().length > 0 &&
    typeof value.conversation_id === "string" &&
    value.conversation_id.trim().length > 0
  );
}
