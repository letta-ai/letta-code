import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type { ClientPreferences } from "./client-preferences";
import type { ExternalToolDefinitionPayload } from "./external-tool-protocol";
import type { RuntimeStartCommand } from "./runtime-start-protocol";
import type { ToolsetPreference } from "./toolset-protocol";

export type InputRuntimeSettings = Pick<
  RuntimeStartCommand,
  | "mode"
  | "mode_is_default"
  | "conversation_source_tags"
  | "execution_settings"
  | "workspace_sandbox"
  | "cwd"
  | "skill_sources"
  | "bundled_skills"
  | "preserve_skill_sources"
  | "tool_policy"
>;

export interface ClientToolsetConfig {
  base?: ToolsetPreference;
  include?: string[];
}

export interface InputCreateMessagePayload {
  external_tools?: { hash: string; tools: ExternalToolDefinitionPayload[] };
  runtime_settings?: InputRuntimeSettings;
  routing_context?: Record<string, unknown>;
  kind: "create_message";
  client_preferences?: ClientPreferences;
  messages: Array<MessageCreate & { client_message_id?: string }>;
  image_failure_mode?: "strict" | "drop";
  client_tool_allowlist?: string[];
  client_toolset?: ClientToolsetConfig;
  exclude_interactive_tools?: boolean;
  response_format?: Record<string, unknown>;
}
