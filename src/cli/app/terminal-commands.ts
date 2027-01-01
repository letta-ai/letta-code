import type {
  LettaAgentClient,
  LettaCodeSession,
} from "@letta-ai/letta-agent-sdk";
import type { Skill, Snapshot } from "@/cli/app/terminal-snapshot";
import { commands as registry } from "@/cli/commands/registry";
import { isRecord } from "@/utils/type-guards";

const sessionBuiltins = new Set([
  "/agents",
  "/clear",
  "/compact",
  "/connect",
  "/context",
  "/context-limit",
  "/doctor",
  "/dream",
  "/exit",
  "/feedback",
  "/hooks",
  "/mods",
  "/statusline",
  "/fork",
  "/help",
  "/init",
  "/login",
  "/logout",
  "/mcp",
  "/memory",
  "/model",
  "/new",
  "/recompile",
  "/reflect",
  "/reload",
  "/rename",
  "/resume",
  "/search",
  "/secret",
  "/skills",
  "/toolset",
  "/usage",
]);
const ARGLESS_COMMANDS = new Set([
  "agents",
  "clear",
  "exit",
  "help",
  "history",
  "login",
  "logout",
  "new",
  "recompile",
  "skills",
  "usage",
]);
export const terminalCommands = [
  ...Object.entries(registry)
    .filter(([cmd]) => sessionBuiltins.has(cmd))
    .map(([cmd, entry]) => ({
      cmd,
      desc: entry.desc,
      order: entry.order ?? 100,
    })),
  { cmd: "/history", desc: "Load older messages", order: 100 },
  {
    cmd: "/channels",
    desc: "Manage channel integrations for this agent",
    order: 100,
  },
  {
    cmd: "/upgrade-letta-code",
    desc: "Upgrade Letta Code on the app-server host",
    order: 100,
  },
  {
    cmd: "/queue",
    desc: "Use /queue remove <number> or /queue resume",
    order: 100,
  },
];

function serverCommands(entries: unknown) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) =>
    isRecord(entry) &&
    typeof entry.id === "string" &&
    typeof entry.description === "string"
      ? [{ cmd: `/${entry.id}`, desc: entry.description, order: 100 }]
      : [],
  );
}

export function sessionCommands(raw?: Record<string, unknown>) {
  const commands = new Map(
    terminalCommands.map((command) => [command.cmd, command]),
  );
  for (const command of serverCommands(raw?.mod_commands))
    commands.set(command.cmd, command);
  for (const command of serverCommands(raw?.current_available_skills)) {
    if (!commands.has(command.cmd)) commands.set(command.cmd, command);
  }
  return [...commands.values()].sort((a, b) => a.order - b.order);
}

export function isSessionSkillCommand(
  id: string,
  raw?: Record<string, unknown>,
) {
  const name = `/${id}`;
  return (
    !terminalCommands.some((command) => command.cmd === name) &&
    !serverCommands(raw?.mod_commands).some(
      (command) => command.cmd === name,
    ) &&
    serverCommands(raw?.current_available_skills).some(
      (command) => command.cmd === name,
    )
  );
}

export function projectAvailableSkills(
  raw: unknown,
  knownSkills?: Skill[],
): Skill[] {
  return (Array.isArray(raw) ? raw : []).flatMap((skill: unknown) => {
    if (
      !isRecord(skill) ||
      typeof skill.name !== "string" ||
      typeof skill.path !== "string"
    )
      return [];
    const path = skill.path.replace(/[\\/]SKILL\.md$/i, "");
    const name = path.split(/[\\/]/).at(-1) || skill.name;
    const known = knownSkills?.find((entry) => entry.path === path);
    return {
      path,
      name,
      description:
        typeof skill.description === "string" ? skill.description : "",
      label: skill.name,
      enabled: known?.enabled ?? skill.source === "global",
    };
  });
}

export function normalizeSessionCommand(text: string): string {
  const [, raw, rest = ""] = /^\/([a-z][\w-]*)\s+([\s\S]*)$/i.exec(text) ?? [];
  const id = raw?.toLowerCase();
  if (!id) return text;
  if (ARGLESS_COMMANDS.has(id)) return `/${id}`;
  if (id === "queue" && !/^(remove|resume)\b/i.test(rest.trim()))
    return "/queue";
  return text;
}

export function targetPickerKind(text: string) {
  if (text === "/agents") return "agents";
  if (text === "/resume") return "resume";
  return undefined;
}

export async function renameTerminalTarget(
  session: LettaCodeSession,
  management: Pick<LettaAgentClient, "agents" | "conversations"> | undefined,
  argument?: string,
) {
  const value = argument?.trim() ?? "";
  const mode = /^(agent|convo)(?:\s+(.*))?$/i.exec(value);
  const name = mode ? mode[2] : value;
  if (!name || value.toLowerCase() === "help")
    return {
      commandOutput: "Usage: /rename agent <name> or /rename convo <name>",
      error: undefined,
    };
  const defaultConversation =
    !session.conversationId || session.conversationId === "default";
  const target =
    mode?.[1]?.toLowerCase() ?? (defaultConversation ? "agent" : "convo");
  if (!management || !session.agentId) throw new Error("Select an agent first");
  if (target === "agent") {
    const agent = await management.agents.update(session.agentId, { name });
    return {
      commandOutput: `Agent renamed to ${agent.name}`,
      agentName: agent.name,
      error: undefined,
    };
  }
  if (defaultConversation || !session.conversationId)
    throw new Error(
      "The default conversation cannot be renamed. Use /rename agent <name>.",
    );
  await management.conversations.update(session.conversationId, {
    summary: name,
  });
  return { commandOutput: `Conversation renamed to ${name}`, error: undefined };
}

export async function resolveResumeTarget(
  session: LettaCodeSession,
  management: Pick<LettaAgentClient, "conversations"> | undefined,
  id: string,
) {
  if (/\s/.test(id.trim())) throw new Error("Usage: /resume <id>");
  if (id === "default" && session.agentId) return session.agentId;
  if (!management) throw new Error("Cannot look up conversations");
  return (await management.conversations.retrieve(id)).id;
}

export function terminalStatusCommand(
  text: string,
  {
    lastTurnTokens,
    tokens,
    queue,
  }: Pick<Snapshot, "lastTurnTokens" | "tokens" | "queue">,
): string | undefined {
  if (text === "/usage") {
    const total = lastTurnTokens ?? tokens;
    return total === undefined
      ? "No turn usage reported by the server yet"
      : `Last turn: ${total} tokens`;
  }
  if (text === "/queue")
    return queue.length
      ? `${queue.length} queued. Use /queue remove <number> or /queue resume.`
      : "The queue is empty.";
  return undefined;
}
