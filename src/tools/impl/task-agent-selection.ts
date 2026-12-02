import type { SubagentConfig } from "@/agent/subagents";
import { MODEL_HIDDEN_SUBAGENT_NAMES } from "@/agent/subagents/subagent-names";
import type { SubagentLaunchArgs } from "@/types/subagent-protocol";
import {
  EXTERNAL_CODING_AGENT_TYPES,
  type ExternalCodingAgentType,
  isExternalCodingAgentType,
} from "./external-coding-agent";

export const TASK_HARNESSES = [
  "letta",
  ...EXTERNAL_CODING_AGENT_TYPES,
] as const;

export function isExternalAgentHarnessOnly(env = process.env): boolean {
  const value = env.LETTA_EXTERNAL_AGENT_HARNESS_ONLY?.toLowerCase();
  return value === "1" || value === "true";
}

export function applySubagentPreset<T extends Partial<SubagentLaunchArgs>>(
  args: T,
): T {
  if (args.subagent_type === undefined) return args;
  return {
    ...args,
    harness: undefined,
    fork_context: undefined,
    model: undefined,
    agent_id: undefined,
    conversation_id: undefined,
    mcp: undefined,
  };
}

export function shouldForkTaskContext(args: {
  fork_context?: unknown;
  subagent_type?: unknown;
  agent_id?: unknown;
  conversation_id?: unknown;
}): boolean {
  return (
    args.subagent_type === undefined &&
    (args.fork_context === true ||
      (args.fork_context === undefined &&
        !args.agent_id &&
        !args.conversation_id))
  );
}

type TaskAgentSelection =
  | { kind: "external"; type: ExternalCodingAgentType }
  | { kind: "letta"; subagentType: string };

export function resolveTaskAgentSelection(
  args: {
    harness?: unknown;
    subagent_type?: unknown;
    fork_context?: unknown;
    agent_id?: unknown;
    conversation_id?: unknown;
  },
  dispatch = false,
): { selection: TaskAgentSelection } | { error: string } {
  const harness = args.harness === undefined ? "letta" : args.harness;
  const name = typeof harness === "string" ? harness.trim() : "";
  if (
    !dispatch &&
    isExternalAgentHarnessOnly() &&
    (args.subagent_type !== undefined || !isExternalCodingAgentType(name))
  ) {
    return {
      error: `Agent requires an external harness and does not accept subagent_type. Use one of: ${EXTERNAL_CODING_AGENT_TYPES.join(", ")}`,
    };
  }

  if (args.subagent_type !== undefined) {
    if (typeof args.subagent_type !== "string" || !args.subagent_type.trim())
      return { error: "subagent_type must be a non-empty string" };
    const name = args.subagent_type.trim();
    if (
      MODEL_HIDDEN_SUBAGENT_NAMES.has(name) ||
      TASK_HARNESSES.some((h) => h === name)
    ) {
      return {
        error: `"${name}" is not a selectable subagent_type. Omit subagent_type to use harness and fork_context, or choose a preset from Available Agents.`,
      };
    }
    return { selection: { kind: "letta", subagentType: name } };
  }
  if (args.fork_context !== undefined && typeof args.fork_context !== "boolean")
    return { error: "fork_context must be a boolean" };
  if (!name) return { error: "harness must be a non-empty string" };
  if (isExternalCodingAgentType(name))
    return { selection: { kind: "external", type: name } };
  if (name !== "letta")
    return {
      error: `Invalid harness "${name}". Use one of: ${TASK_HARNESSES.join(", ")}`,
    };
  return {
    selection: {
      kind: "letta",
      subagentType: shouldForkTaskContext(args) ? "fork" : "general-purpose",
    },
  };
}

export function listSubagentTypes(configNames: string[]): string {
  return (
    configNames
      .filter((name) => !MODEL_HIDDEN_SUBAGENT_NAMES.has(name))
      .join(", ") || "(none)"
  );
}

export function preparedConversationConfig(): SubagentConfig {
  return {
    name: "custom",
    description: "Prepared conversation",
    systemPrompt: "",
    allowedTools: "all",
    recommendedModel: "inherit",
    skills: [],
    fork: false,
    launchProfile: "default",
  };
}

export function resolveTaskLaunchPath(
  args: {
    harness?: unknown;
    subagent_type?: unknown;
    agent_id?: unknown;
    conversation_id?: unknown;
    computer?: unknown;
  },
  resolvedComputer?: string,
): "dispatch" | "legacy" {
  if (
    !isExternalAgentHarnessOnly() &&
    (args.subagent_type !== undefined ||
      args.harness === undefined ||
      (typeof args.harness === "string" && args.harness.trim() === "letta")) &&
    args.agent_id === undefined &&
    args.conversation_id === undefined &&
    args.computer === undefined &&
    resolvedComputer === undefined
  )
    return "dispatch";
  return "legacy";
}
