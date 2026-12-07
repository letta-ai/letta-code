import { parseTaskCloudOptions } from "@/tools/impl/task-cloud-options";
import type {
  LaunchSubagentCommand,
  LaunchSubagentWireArgs,
  ReadSubagentEventsCommand,
  SubagentLaunchArgs,
  SubagentMessageCommand,
  SubagentStopCommand,
} from "@/types/subagent-protocol";
import { isCloudRepositoryNames } from "@/utils/cloud-repository-roots";
import { isForwardedSkillFiles } from "@/utils/forwarded-skill-files";
import { isAgentRuntimeScope } from "./protocol-validation";

const ARGUMENTS = new Set([
  "harness",
  "subagent_type",
  "fork_context",
  "prompt",
  "file_paths",
  "description",
  "model",
  "reasoning_effort",
  "agent_id",
  "conversation_id",
  "client_message_id",
  "computer",
  "cloud_skill_repositories",
  "forwarded_skills",
  "max_turns",
  "mcp",
]);

function validFilePaths(value: unknown) {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length >= 1 &&
      value.length <= 10 &&
      value.every((path) => typeof path === "string" && path.length > 0))
  );
}

export function isLaunchSubagentCommand(
  value: unknown,
): value is LaunchSubagentCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<LaunchSubagentCommand>;
  if (
    c.type !== "launch_subagent" ||
    typeof c.request_id !== "string" ||
    !c.request_id.trim() ||
    !isAgentRuntimeScope(c.runtime) ||
    !c.runtime.agent_id.trim() ||
    !c.runtime.conversation_id.trim() ||
    (c.runtime.acting_user_id !== undefined &&
      typeof c.runtime.acting_user_id !== "string") ||
    (c.tool_call_id !== undefined &&
      (typeof c.tool_call_id !== "string" || !c.tool_call_id.trim())) ||
    (c.notify !== undefined && c.notify !== "caller") ||
    (c.worker_persists_status !== undefined &&
      (c.worker_persists_status !== true || c.notify !== "caller")) ||
    (c.cloud_persistence !== undefined &&
      (c.worker_persists_status !== true ||
        "error" in parseTaskCloudOptions("cloud", c.cloud_persistence))) ||
    !c.args ||
    typeof c.args !== "object" ||
    Array.isArray(c.args)
  )
    return false;
  const args = c.args as unknown as Record<string, unknown>;
  if (Object.keys(args).some((key) => !ARGUMENTS.has(key))) return false;
  if (
    !validFilePaths(args.file_paths) ||
    typeof args.prompt !== "string" ||
    !args.prompt.trim() ||
    typeof args.description !== "string" ||
    !args.description.trim()
  )
    return false;
  if (args.fork_context !== undefined && typeof args.fork_context !== "boolean")
    return false;
  for (const key of [
    "harness",
    "subagent_type",
    "model",
    "reasoning_effort",
    "agent_id",
    "conversation_id",
    "client_message_id",
    "computer",
  ]) {
    if (
      args[key] !== undefined &&
      (typeof args[key] !== "string" || !(args[key] as string).trim())
    )
      return false;
  }
  if (
    args.cloud_skill_repositories !== undefined &&
    !isCloudRepositoryNames(args.cloud_skill_repositories)
  )
    return false;
  if (
    args.forwarded_skills !== undefined &&
    !isForwardedSkillFiles(args.forwarded_skills)
  )
    return false;
  if (
    args.mcp !== undefined &&
    (!args.mcp || typeof args.mcp !== "object" || Array.isArray(args.mcp))
  )
    return false;
  return (
    args.max_turns === undefined ||
    (typeof args.max_turns === "number" &&
      Number.isSafeInteger(args.max_turns) &&
      args.max_turns > 0)
  );
}

const LEGACY_EXTERNAL_SUBAGENT_TYPES = new Set([
  "antigravity",
  "claude-code",
  "codex",
  "cursor",
  "opencode",
]);

export function toSubagentLaunchArgs(
  args: LaunchSubagentWireArgs,
): SubagentLaunchArgs {
  if (
    args.subagent_type === undefined ||
    args.harness !== undefined ||
    args.fork_context !== undefined
  )
    return args;
  const { subagent_type: wireType, ...launchArgs } = args;
  const type = wireType.trim();
  if (LEGACY_EXTERNAL_SUBAGENT_TYPES.has(type))
    return { ...launchArgs, harness: type, fork_context: false };
  if (type === "fork") return { ...launchArgs, fork_context: true };
  if (type === "general-purpose") return { ...launchArgs, fork_context: false };
  return { ...launchArgs, subagent_type: type };
}

function hasValidControlBase(value: unknown): value is Record<
  string,
  unknown
> & {
  request_id: string;
  runtime: SubagentMessageCommand["runtime"];
  agent_id: string;
} {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.request_id === "string" &&
    c.request_id.trim().length > 0 &&
    isAgentRuntimeScope(c.runtime) &&
    c.runtime.agent_id.trim().length > 0 &&
    c.runtime.conversation_id.trim().length > 0 &&
    typeof c.agent_id === "string" &&
    c.agent_id.trim().length > 0
  );
}

export function isSubagentMessageCommand(
  value: unknown,
): value is SubagentMessageCommand {
  if (!hasValidControlBase(value) || value.type !== "subagent_message")
    return false;
  return (
    (value.publish_result === undefined || value.publish_result === true) &&
    (value.persist_status === undefined ||
      typeof value.persist_status === "boolean") &&
    (value.worker_session_id === undefined ||
      (typeof value.worker_session_id === "string" &&
        value.worker_session_id.trim().length > 0)) &&
    (value.notify_parent_on_completion === undefined ||
      typeof value.notify_parent_on_completion === "boolean") &&
    validFilePaths(value.file_paths) &&
    typeof value.message === "string" &&
    value.message.trim().length > 0 &&
    (value.tool_call_id === undefined ||
      (typeof value.tool_call_id === "string" &&
        value.tool_call_id.trim().length > 0))
  );
}

export function isSubagentStopCommand(
  value: unknown,
): value is SubagentStopCommand {
  if (!hasValidControlBase(value) || value.type !== "subagent_stop")
    return false;
  if (
    value.client_message_id !== undefined &&
    (typeof value.client_message_id !== "string" ||
      !value.client_message_id.trim())
  )
    return false;
  if (value.worker_session_id !== undefined)
    return (
      typeof value.worker_session_id === "string" &&
      value.worker_session_id.trim().length > 0 &&
      value.conversation === undefined
    );
  if (value.conversation === undefined) return true;
  const scope = value.conversation as Record<string, unknown> | null;
  return Boolean(
    scope &&
      typeof scope === "object" &&
      typeof scope.conversation_id === "string" &&
      (scope.agent_id === null || typeof scope.agent_id === "string"),
  );
}

export function isReadSubagentEventsCommand(
  value: unknown,
): value is ReadSubagentEventsCommand {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<ReadSubagentEventsCommand>;
  return (
    c.type === "read_subagent_events" &&
    typeof c.request_id === "string" &&
    c.request_id.trim().length > 0 &&
    isAgentRuntimeScope(c.runtime) &&
    c.runtime.agent_id.trim().length > 0 &&
    c.runtime.conversation_id.trim().length > 0 &&
    typeof c.subagent_id === "string" &&
    c.subagent_id.trim().length > 0 &&
    typeof c.after_seq === "number" &&
    Number.isSafeInteger(c.after_seq) &&
    c.after_seq >= 0 &&
    (c.max_bytes === undefined ||
      (typeof c.max_bytes === "number" &&
        Number.isSafeInteger(c.max_bytes) &&
        c.max_bytes > 0))
  );
}
