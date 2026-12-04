const AGENT_TOOL_NAMES = ["Agent", "agent", "Dispatch", "dispatch"];
const HANDOFF_TOOL_NAMES = ["Handoff", "handoff", "Task", "task"];

export function subagentToolName(
  name: string,
): "Agent" | "Handoff" | undefined {
  if (AGENT_TOOL_NAMES.includes(name)) return "Agent";
  if (HANDOFF_TOOL_NAMES.includes(name)) return "Handoff";
  return undefined;
}

export function subagentToolAliases(name: string): readonly string[] {
  const canonical = subagentToolName(name);
  return canonical === "Agent"
    ? AGENT_TOOL_NAMES
    : canonical === "Handoff"
      ? HANDOFF_TOOL_NAMES
      : [];
}
