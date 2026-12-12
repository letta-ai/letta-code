import type { ToolName } from "./tool-definitions";
import type {
  ToolsetName,
  ToolsetOption,
  ToolsetPreference,
} from "./toolset-types";

interface ToolsetDefinition extends Omit<ToolsetOption, "id"> {
  tools: readonly ToolName[];
}

export const SCOPED_BACKGROUND_TOOLS = new Set([
  "Monitor",
  "Workflow",
  "CodeMode",
  "Agent",
  "Repl",
]);

export const WORKTREE_TOOL_NAMES = new Set<ToolName>([
  "EnterWorktree",
  "ExitWorktree",
]);

export const TOOLSET_CATALOG: Readonly<Record<ToolsetName, ToolsetDefinition>> =
  {
    letta: {
      display_name: "Letta",
      label: "Letta toolset",
      description: "Experimental unified toolset for every model",
      is_featured: true,
      tools: [
        "EnterWorktree",
        "ExitWorktree",
        "SetWorkingDirectory",
        "Handoff",
        "Agent",
        "SendAgentMessage",
        "ListAgents",
        "Monitor",
        "WatchPR",
        "Wake",
        "TaskStop",
        "Skill",
        "Memory",
        "CodeMode",
        "CodeModeWait",
        "Workflow",
        "Repl",
        "exec_command",
        "write_stdin",
        "Read",
        "Edit",
        "Write",
        "ViewImage",
        "UpdatePlan",
      ],
    },
    none: {
      display_name: "None",
      label: "None",
      description: "Empty built-in preset; keeps connected tools",
      is_featured: true,
      tools: [],
    },
    default: {
      display_name: "Claude",
      label: "Claude toolset",
      description:
        "Optimized for Anthropic models, recommended for all non-OpenAI models",
      is_featured: true,
      tools: [
        "Bash",
        "Monitor",
        "WatchPR",
        "Wake",
        "EnterWorktree",
        "ExitWorktree",
        "SetWorkingDirectory",
        "Edit",
        "TaskStop",
        "Read",
        "Skill",
        "Memory",
        "CodeMode",
        "CodeModeWait",
        "Workflow",
        "Repl",
        "Handoff",
        "Agent",
        "SendAgentMessage",
        "ListAgents",
        "TaskCreate",
        "TaskGet",
        "TaskList",
        "TaskUpdate",
        "Write",
      ],
    },
    codemode: {
      display_name: "Code Mode",
      label: "Code Mode only (experimental)",
      description: "Expose CodeMode and call other tools from scripts",
      is_featured: false,
      tools: ["CodeMode", "CodeModeWait"],
    },
    codex: {
      display_name: "Codex",
      label: "Codex toolset",
      description: "Optimized for GPT/Codex models",
      is_featured: true,
      tools: [
        "EnterWorktree",
        "ExitWorktree",
        "SetWorkingDirectory",
        "Handoff",
        "Agent",
        "SendAgentMessage",
        "ListAgents",
        "Monitor",
        "WatchPR",
        "Wake",
        "TaskStop",
        "Skill",
        "Memory",
        "CodeMode",
        "CodeModeWait",
        "Workflow",
        "Repl",
        "exec_command",
        "write_stdin",
        "ViewImage",
        "ApplyPatch",
        "UpdatePlan",
      ],
    },
  };

export const TOOLSET_OPTIONS: readonly ToolsetOption[] = [
  {
    id: "auto",
    display_name: "Auto",
    label: "Auto",
    description: "Auto-select based on the model",
    is_featured: true,
  },
  ...(Object.keys(TOOLSET_CATALOG) as ToolsetName[]).map((id) => {
    const { tools: _tools, ...option } = TOOLSET_CATALOG[id];
    return { id, ...option };
  }),
];

export function isToolsetPreference(
  value: unknown,
): value is ToolsetPreference {
  return TOOLSET_OPTIONS.some((option) => option.id === value);
}
