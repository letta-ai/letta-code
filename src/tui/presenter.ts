import type {
  MessageContentItem,
  TranscriptRow,
  TranscriptToolCallRow,
} from "@letta-ai/letta-agent-sdk";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import {
  buildMessageContentFromDisplay,
  resolvePlaceholders,
} from "@/cli/helpers/paste-registry";
import type { SubagentGroupItem } from "@/cli/helpers/subagent-aggregation";
import {
  projectTaskTodos,
  type TaskTodo,
} from "@/cli/helpers/task-tool-transcript";
import { isTaskCrudTool, isTaskTool } from "@/cli/helpers/tool-name-mapping";
import type { PermissionMode } from "@/permissions/mode";
import { isRecord } from "@/utils/type-guards";

export type ToolItem = {
  kind: "tool";
  key: string;
  row: TranscriptToolCallRow;
  input: Record<string, unknown>;
  inputComplete: boolean;
  todos?: TaskTodo[];
  approval?: "current" | "pending";
  live: boolean;
};

export type TranscriptItem =
  | { kind: "status"; key: string; lines: string[] }
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string; live: boolean }
  | {
      kind: "reasoning";
      key: string;
      text: string;
      live: boolean;
      durationMs?: number;
    }
  | ToolItem
  | { kind: "error"; key: string; text: string }
  | { kind: "command"; key: string; input: string; output: string }
  | { kind: "subagent_group"; key: string; group: SubagentGroupItem };

export type RowLifecycleView = {
  finished: ReadonlySet<string>;
  durations: ReadonlyMap<string, number>;
};

export type PresentOptions = {
  lifecycle: RowLifecycleView;
  approvedArguments: ReadonlyMap<string, Record<string, unknown>>;
  initialName?: string;
};

function toolInput(
  row: TranscriptToolCallRow,
  approved: ReadonlyMap<string, Record<string, unknown>>,
): { input: Record<string, unknown>; complete: boolean } {
  const override = approved.get(row.toolCallId);
  if (override) return { input: override, complete: true };
  if (row.argumentsComplete) return { input: row.toolInput, complete: true };
  if (row.rawArguments) {
    try {
      const parsed: unknown = JSON.parse(row.rawArguments);
      if (isRecord(parsed)) return { input: parsed, complete: true };
    } catch {}
  }
  return { input: row.toolInput, complete: false };
}

function startLines(state: Snapshot, initialName?: string): string[] {
  const name = state.agentName ?? initialName ?? "your agent";
  return [
    `Resuming ${state.resumedHistory ? "" : "new "}conversation with **${name}**`,
    ...(state.resumedHistory
      ? []
      : [
          "→ **/rename**    name your agent",
          "→ **/init**      initialize your agent's memory",
        ]),
    "→ **/agents**    list all agents",
    "→ **/resume**    browse all conversations",
    "→ **/new**       start a new conversation",
    ...(state.resumedHistory
      ? ["→ **/init**      initialize your agent's memory"]
      : []),
  ];
}

export function presentTranscript(
  state: Snapshot,
  options: PresentOptions,
): TranscriptItem[] {
  if (state.status === "connecting" && state.rows.length === 0) return [];
  const { lifecycle, approvedArguments } = options;
  const todos = projectTaskTodos(
    state.rows.flatMap((row) =>
      row.kind === "tool_call" && isTaskCrudTool(row.toolName)
        ? [
            {
              id: row.key,
              name: row.toolName,
              argsText: row.rawArguments ?? JSON.stringify(row.toolInput),
              resultText: row.result?.content,
              resultOk: row.result && !row.result.isError,
            },
          ]
        : [],
    ),
  );
  const currentId = state.approvals[0]?.context?.toolCallId;
  const pendingIds = new Set(
    state.approvals.slice(1).map((approval) => approval.context?.toolCallId),
  );
  const grouped = new Set<string>([
    ...state.notices.flatMap((notice) => notice.toolCallIds ?? []),
    ...(state.subagents ?? []).flatMap((agent) =>
      agent.toolCallId ? [agent.toolCallId] : [],
    ),
  ]);
  const queuedIds = new Set(state.queue.map((item) => item.clientMessageId));
  const noticesAt = new Map<number, Snapshot["notices"][number][]>();
  for (const notice of state.notices) {
    const index = Math.min(state.committed, notice.index);
    noticesAt.set(index, [...(noticesAt.get(index) ?? []), notice]);
  }
  const items: TranscriptItem[] = [
    {
      kind: "status",
      key: "session-start",
      lines: startLines(state, options.initialName),
    },
  ];
  const pushNotices = (index: number) => {
    for (const notice of noticesAt.get(index) ?? []) {
      if (notice.group)
        items.push({
          kind: "subagent_group",
          key: `notice:${notice.id}`,
          group: notice.group,
        });
      else if (notice.input)
        items.push({
          kind: "command",
          key: `notice:${notice.id}`,
          input: notice.input,
          output: notice.text,
        });
      else
        items.push({
          kind: "error",
          key: `notice:${notice.id}`,
          text: notice.text,
        });
    }
  };
  pushNotices(0);
  for (const [index, row] of state.rows.entries()) {
    const item = presentRow(row, index >= state.committed);
    if (item) items.push(item);
    pushNotices(index + 1);
  }
  if (state.commandOutput)
    items.push({
      kind: "status",
      key: "command-output",
      lines: state.commandOutput.split("\n"),
    });
  if (state.error)
    items.push({ kind: "error", key: "session-error", text: state.error });
  if (state.status === "offline")
    items.push({
      kind: "status",
      key: "offline",
      lines: ["Disconnected · r to reconnect"],
    });
  const background = state.device?.raw?.background_processes;
  if (Array.isArray(background))
    for (const item of background) {
      if (!isRecord(item)) continue;
      items.push({
        kind: "status",
        key: `background:${String(item.process_id)}`,
        lines: [
          `${String(item.kind)} · ${String(item.description ?? item.command)} · ${String(item.status)}`,
        ],
      });
    }
  return items;

  function presentRow(
    row: TranscriptRow,
    uncommitted: boolean,
  ): TranscriptItem | undefined {
    const live = !lifecycle.finished.has(row.key);
    if (row.kind === "tool_call") {
      if (isTaskTool(row.toolName) && grouped.has(row.toolCallId)) return;
      const { input, complete } = toolInput(row, approvedArguments);
      return {
        kind: "tool",
        key: row.key,
        row,
        input,
        inputComplete: complete,
        todos: todos.get(row.key),
        approval:
          row.toolCallId === currentId
            ? "current"
            : pendingIds.has(row.toolCallId)
              ? "pending"
              : undefined,
        live,
      };
    }
    if (row.kind === "user") {
      if (uncommitted && row.otid && queuedIds.has(row.otid)) return;
      return { kind: "user", key: row.key, text: row.text };
    }
    if (row.kind === "reasoning")
      return {
        kind: "reasoning",
        key: row.key,
        text: row.text,
        live,
        durationMs: lifecycle.durations.get(row.key),
      };
    if (row.kind === "assistant")
      return { kind: "assistant", key: row.key, text: row.text, live };
    return { kind: "status", key: row.key, lines: row.text.split("\n") };
  }
}

export type QueueRow = { id: string; text: string; paused: boolean };

export function presentQueue(state: Snapshot): QueueRow[] {
  return state.queue
    .filter((item) => item.source === "user")
    .map(({ content, id }) => ({
      id,
      paused: state.pausedQueueIds?.includes(id) ?? false,
      text:
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((part) =>
                  isRecord(part) && part.type === "text"
                    ? String(part.text)
                    : "[Attachment]",
                )
                .join(" ")
            : "[Message]",
    }));
}

export type FooterModel = {
  agentName?: string;
  model?: string;
  effort?: string;
  permissionMode: PermissionMode;
  status: Snapshot["status"];
};

export function presentFooter(
  state: Snapshot,
  modelDisplayName: string | undefined,
  initialName?: string,
): FooterModel {
  const effort = sessionDisplayEffort(state);
  return {
    agentName: state.agentName ?? initialName,
    model: modelDisplayName,
    effort: effort && effort !== "none" ? effort : undefined,
    permissionMode: state.device?.permissionMode ?? "standard",
    status: state.status,
  };
}

export function isStreaming(state: Snapshot): boolean {
  return (
    state.turnActive &&
    state.activity !== "Interrupted" &&
    state.activity !== "Interrupt requested"
  );
}

export type SubmissionIntent =
  | { type: "none" }
  | { type: "resume_queue" }
  | { type: "exit" }
  | { type: "send"; text: string; content?: MessageContentItem[] };

const IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export function submissionIntent(
  raw: string,
  hasPausedQueue: boolean,
): SubmissionIntent {
  const text = resolvePlaceholders(raw).trimEnd();
  if (!text)
    return hasPausedQueue ? { type: "resume_queue" } : { type: "none" };
  if (text === "/exit") return { type: "exit" };
  const parts: MessageContentItem[] = buildMessageContentFromDisplay(raw).map(
    (part) => {
      if (part.type === "text") return part;
      const { media_type, data } = part.source;
      if (!IMAGE_TYPES.has(media_type))
        throw new Error("Unsupported image type");
      return {
        type: "image",
        source: {
          type: "base64",
          media_type: media_type as "image/jpeg",
          data,
        },
      };
    },
  );
  return {
    type: "send",
    text,
    content: parts.some((part) => part.type === "image") ? parts : undefined,
  };
}

const MODE_CYCLE: PermissionMode[] = [
  "unrestricted",
  "acceptEdits",
  "standard",
];

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  const index = MODE_CYCLE.indexOf(mode);
  return MODE_CYCLE[(index + 1) % MODE_CYCLE.length] ?? "standard";
}

const LOCAL_COMMANDS = new Set([
  "agents",
  "clear",
  "connect",
  "exit",
  "help",
  "history",
  "login",
  "logout",
  "mcp",
  "memory",
  "model",
  "new",
  "queue",
  "rename",
  "resume",
  "skills",
  "usage",
]);

function commandIds(entries: unknown): string[] {
  return Array.isArray(entries)
    ? entries.flatMap((entry) =>
        isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
      )
    : [];
}

export function unsupportedCommand(
  text: string,
  raw: Record<string, unknown> | undefined,
): string | undefined {
  const match = /^\/([a-z][\w-]*)(?:\s|$)/i.exec(text);
  const id = match?.[1];
  if (!id || !raw || !Array.isArray(raw.supported_commands)) return undefined;
  if (
    LOCAL_COMMANDS.has(id) ||
    raw.supported_commands.includes(id) ||
    commandIds(raw.mod_commands).includes(id) ||
    commandIds(raw.current_available_skills).includes(id)
  )
    return undefined;
  return id;
}
