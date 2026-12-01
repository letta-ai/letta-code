import { truncateToWidth } from "@earendil-works/pi-tui";
import type { sessionSubagents } from "@/cli/app/session-subagents";
import { CLI_GLYPHS } from "@/cli/helpers/glyphs";
import type { SubagentGroupItem } from "@/cli/helpers/subagent-aggregation";
import {
  formatStats,
  getSubagentModelDisplay,
  getTreeChars,
} from "@/cli/helpers/subagent-display";
import { sanitizeLine } from "@/tui/sanitize";
import { theme } from "@/tui/theme";

type LiveSubagent = ReturnType<typeof sessionSubagents>[number];
type GroupAgent = SubagentGroupItem["agents"][number];

function plural(count: number): string {
  return `${count} agent${count === 1 ? "" : "s"}`;
}

function describe(
  agent: { description: string; type: string; model?: string },
  stats: string,
  dimTitle: boolean,
): string {
  const title = sanitizeLine(agent.description);
  const model = getSubagentModelDisplay(agent.model);
  return [
    dimTitle ? theme.dim(title) : theme.bold(title),
    theme.dim(` · ${sanitizeLine(agent.type).toLowerCase()}`),
    model ? theme.dim(` · ${sanitizeLine(model.label)}`) : "",
    theme.dim(` · ${stats}`),
  ].join("");
}

export function renderSubagentGroup(
  group: SubagentGroupItem,
  width: number,
): string[] {
  const agents: GroupAgent[] = group.agents;
  const failed = agents.some((agent) => agent.status === "error");
  const running = agents.some((agent) => agent.status === "running");
  const mark = failed
    ? theme.error(CLI_GLYPHS.bullet)
    : running
      ? theme.dim(CLI_GLYPHS.bullet)
      : theme.success(CLI_GLYPHS.bullet);
  const lines = [
    "",
    `${mark} ${running ? "Running" : "Ran"} ${theme.bold(plural(agents.length))}`,
  ];
  for (const [index, agent] of agents.entries()) {
    const { treeChar, continueChar } = getTreeChars(
      index === agents.length - 1,
    );
    lines.push(
      truncateToWidth(
        `  ${theme.dim(treeChar)} ${describe(agent, formatStats(agent.toolCount, agent.totalTokens), false)}`,
        width,
        "…",
      ),
    );
    if (agent.agentURL)
      lines.push(
        truncateToWidth(
          `  ${theme.dim(continueChar)} ${theme.dim(`└ Subagent: ${sanitizeLine(agent.agentURL)}`)}`,
          width,
          "…",
        ),
      );
    if (agent.status === "error")
      lines.push(
        `  ${theme.dim(continueChar)}    ${theme.error(sanitizeLine(agent.error ?? "Error"))}`,
      );
    else if (!(agent.isBackground && !agent.agentURL))
      lines.push(
        `  ${theme.dim(continueChar)}    ${theme.dim(agent.status === "running" ? "Running in the background" : "Done")}`,
      );
  }
  return lines;
}

function liveStatus(agent: LiveSubagent): string {
  if (agent.status === "completed") return "Done";
  if (agent.status === "error") return sanitizeLine(agent.error ?? "Error");
  const last = agent.toolCalls.at(-1);
  if (last) return sanitizeLine(last.name);
  return agent.status === "pending" ? "Launching..." : "Thinking";
}

export function renderLiveSubagents(
  agents: readonly LiveSubagent[],
  width: number,
  expanded: boolean,
): string[] {
  if (!agents.length) return [];
  const lines = [
    "",
    `${theme.warning(CLI_GLYPHS.bullet)} Running ${theme.bold(plural(agents.length))} ${theme.faint(`(ctrl+o to ${expanded ? "collapse" : "expand"})`)}`,
  ];
  for (const [index, agent] of agents.entries()) {
    const { treeChar, continueChar } = getTreeChars(
      index === agents.length - 1,
    );
    lines.push(
      truncateToWidth(
        `  ${theme.dim(treeChar)} ${describe(agent, formatStats(agent.toolCalls.length, agent.totalTokens), agent.status !== "completed")}`,
        width,
        "…",
      ),
    );
    if (expanded)
      for (const call of agent.toolCalls.slice(-8))
        lines.push(
          truncateToWidth(
            `  ${theme.dim(continueChar)}    ${theme.dim(`${sanitizeLine(call.name)}(${sanitizeLine(call.args)})`)}`,
            width,
            "…",
          ),
        );
    const status = liveStatus(agent);
    lines.push(
      `  ${theme.dim(continueChar)}    ${agent.status === "error" ? theme.error(status) : theme.dim(status)}`,
    );
  }
  return lines;
}
