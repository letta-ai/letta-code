import type { ForwardedSkillFile } from "@/utils/forwarded-skill-files";
import type {
  AgentRuntimeScope,
  ConversationRuntimeScope,
} from "./runtime-scope";

export interface SubagentLaunchArgs {
  file_paths?: string[];
  harness?: string;
  subagent_type?: string;
  fork_context?: boolean;
  prompt: string;
  description: string;
  client_message_id?: string;
  model?: string;
  reasoning_effort?: string;
  agent_id?: string;
  conversation_id?: string;
  computer?: string;
  mcp?: {
    inherit: boolean;
    servers?: string[];
  };
  max_turns?: number;
  skills?: string[];
}

export type SubagentLaunchResult =
  | {
      success: true;
      task_id: string;
      worker_persists_status?: true;
      output_file: string;
      agent_id: string | null;
      conversation_id: string | null;
    }
  | {
      success: false;
      error: string;
      error_code?: SubagentStartupErrorCode;
    };

export type SubagentStartupErrorCode = "not_installed" | "not_signed_in";

export type SubagentLaunchNotify = "caller";

export type LaunchSubagentWireArgs = Omit<SubagentLaunchArgs, "skills"> & {
  forwarded_skills?: ForwardedSkillFile[];
  cloud_skill_repositories?: string[];
};

export interface LaunchSubagentCommand {
  type: "launch_subagent";
  request_id: string;
  runtime: AgentRuntimeScope;
  args: LaunchSubagentWireArgs;
  tool_call_id?: string;
  notify?: SubagentLaunchNotify;
  worker_persists_status?: true;
  cloud_persistence?: {
    repositories?: string[];
    sandbox_size?: "regular" | "large" | "xlarge";
  };
}

export type LaunchSubagentResponse = SubagentLaunchResult & {
  type: "launch_subagent_response";
  request_id: string;
  runtime?: AgentRuntimeScope;
};

export interface SubagentMessageCommand {
  type: "subagent_message";
  request_id: string;
  runtime: AgentRuntimeScope;
  agent_id: string;
  message: string;
  persist_status?: boolean;
  publish_result?: true;
  worker_session_id?: string;
  notify_parent_on_completion?: boolean;
  file_paths?: string[];
  tool_call_id?: string;
}

export type SubagentMessageResponse = {
  type: "subagent_message_response";
  request_id: string;
  runtime?: AgentRuntimeScope;
} & (
  | {
      success: true;
      delivery: "steered" | "queued" | "resumed";
      worker_persists_status?: true;
    }
  | { success: false; error: string }
);

export interface SubagentStopCommand {
  worker_session_id?: string;
  conversation?: ConversationRuntimeScope;
  client_message_id?: string;
  type: "subagent_stop";
  request_id: string;
  runtime: AgentRuntimeScope;
  agent_id: string;
}

export interface SubagentStopResponse {
  cleanup_confirmed?: boolean;
  type: "subagent_stop_response";
  request_id: string;
  runtime: AgentRuntimeScope;
  agent_id: string;
  success: boolean;
  stopped: boolean;
  error?: string;
}

export interface SubagentEvents {
  event_seq?: number;
}

export interface SubagentEventRecord {
  seq: number;
  at: string;
  type: string;
  [key: string]: unknown;
}

export interface ReadSubagentEventsCommand {
  type: "read_subagent_events";
  request_id: string;
  runtime: AgentRuntimeScope;
  subagent_id: string;
  after_seq: number;
  max_bytes?: number;
}

export type ReadSubagentEventsResponse = {
  type: "read_subagent_events_response";
  request_id: string;
  runtime: AgentRuntimeScope;
  subagent_id: string;
} & (
  | {
      success: true;
      events: SubagentEventRecord[];
      next_seq: number;
      has_more: boolean;
      missed: number;
    }
  | { success: false; error: string }
);
