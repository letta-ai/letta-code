export type SharedReminderMode =
  | "interactive"
  | "headless-one-shot"
  | "headless-bidirectional"
  | "listen"
  | "subagent";

export type SharedReminderId =
  | "session-context"
  | "workspace-trust"
  | "conversation-bootstrap"
  | "agent-info"
  | "variables-info"
  | "secrets-info"
  | "mcp-servers-info"
  | "permission-mode"
  | "command-io"
  | "toolset-change"
  | "disk-space";

export interface SharedReminderDefinition {
  id: SharedReminderId;
  description: string;
  modes: SharedReminderMode[];
}

export const SHARED_REMINDER_CATALOG: ReadonlyArray<SharedReminderDefinition> =
  [
    {
      id: "session-context",
      description: "First-turn device/git/cwd context",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "workspace-trust",
      description: "Skipped project hooks and permissions",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "conversation-bootstrap",
      description: "First-turn prior-conversation bootstrap context",
      modes: ["interactive", "listen"],
    },
    {
      id: "agent-info",
      description: "Agent identity (ID, name, server, memory dir)",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "variables-info",
      description: "Available plain variable names and values",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "secrets-info",
      description: "Available secret names for $SECRET_NAME substitution",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "mcp-servers-info",
      description: "MCP server names, tool counts, and optional descriptions",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "permission-mode",
      description: "Permission mode reminder",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
    {
      id: "command-io",
      description: "Recent slash command input/output context",
      modes: ["interactive"],
    },
    {
      id: "toolset-change",
      description: "Client-side toolset change context",
      modes: ["interactive"],
    },
    {
      id: "disk-space",
      description: "Low disk space warning in managed Cloud sandboxes",
      modes: [
        "interactive",
        "headless-one-shot",
        "headless-bidirectional",
        "listen",
      ],
    },
  ];

export const SHARED_REMINDER_IDS = SHARED_REMINDER_CATALOG.map(
  (entry) => entry.id,
);

const SHARED_REMINDER_BY_ID = new Map<
  SharedReminderId,
  SharedReminderDefinition
>(SHARED_REMINDER_CATALOG.map((entry) => [entry.id, entry]));

export function reminderEnabledInMode(
  id: SharedReminderId,
  mode: SharedReminderMode,
): boolean {
  return SHARED_REMINDER_BY_ID.get(id)?.modes.includes(mode) ?? false;
}
