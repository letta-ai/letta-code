import {
  type Component,
  type Container,
  Markdown,
  type MarkdownTheme,
  Text,
} from "@earendil-works/pi-tui";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { colors, hexToBgAnsi, hexToFgAnsi } from "@/cli/helpers/colors";
import { highlightCode } from "@/cli/helpers/syntax-highlight";
import {
  projectTaskTodos,
  type TaskTodo,
} from "@/cli/helpers/task-tool-transcript";
import { isTaskCrudTool } from "@/cli/helpers/tool-name-mapping";
import type { DiffPreview } from "@/types/protocol_v2";
import { getVersion } from "@/version";
import { accent, bold, muted, safeText } from "./style";
import { toolOutput, toolResult } from "./tool-output";

const style = (code: number) => (s: string) =>
  "\x1b[" + code + "m" + s + "\x1b[0m";
const theme: MarkdownTheme = {
  highlightCode: (code, language) =>
    highlightCode(code, language ?? "")?.map((line) =>
      line
        .map((span) => hexToFgAnsi(span.color) + span.text + "\x1b[39m")
        .join(""),
    ) ?? code.split("\n"),
  heading: style(1),
  link: style(4),
  linkUrl: style(2),
  code: style(36),
  codeBlock: style(36),
  codeBlockBorder: style(2),
  quote: style(3),
  quoteBorder: style(2),
  hr: style(2),
  listBullet: style(36),
  bold: style(1),
  italic: style(3),
  strikethrough: style(9),
  underline: style(4),
};
type Row = Snapshot["rows"][number];
type View = {
  thinking: boolean;
  reminders: boolean;
  mode: string;
  model?: string;
  durations: ReadonlyMap<string, number>;
  diffs: ReadonlyMap<string, readonly DiffPreview[]>;
};
const markdown = new WeakMap<Row, Markdown>();
function renderRow(
  row: Row,
  view: View,
  tasks?: TaskTodo[],
): Component | undefined {
  if (row.kind === "assistant") {
    let widget = markdown.get(row);
    if (!widget) {
      widget = new Markdown(safeText(row.text), 1, 0, theme);
      markdown.set(row, widget);
    }
    return widget;
  }
  if (row.kind === "tool_call") {
    const body = toolOutput(
      row.toolName,
      tasks ? { todos: tasks } : row.toolInput,
      view.diffs.get(row.toolCallId),
    );
    return new Text(
      [
        muted(
          row.result?.isError
            ? "✗ Failed"
            : row.status === "complete"
              ? "✓ Finished"
              : "● Running",
        ) +
          "  " +
          body,
        row.result && !tasks && toolResult(row.result.content),
      ]
        .filter(Boolean)
        .join("\n"),
      1,
      0,
    );
  }
  if (row.kind === "reasoning") {
    const ms = view.durations.get(row.key);
    return new Text(
      muted(
        (ms === undefined
          ? "Thinking"
          : "Thought for " + Math.max(1, Math.round(ms / 1000)) + "s") +
          "  ·  Ctrl+T",
      ) + (view.thinking ? "\n" + safeText(row.text) : ""),
      1,
      0,
    );
  }
  const stripped = stripSystemReminders(row.text);
  const hasReminder = /<system-(?:reminder|alert)>/.test(row.text);
  if (!stripped && !hasReminder) return;
  const body = [
    hasReminder ? muted("System reminder  ·  Ctrl+R") : "",
    view.reminders && hasReminder ? safeText(row.text) : safeText(stripped),
  ]
    .filter(Boolean)
    .join("\n");
  return new Text(
    "› " + body,
    1,
    0,
    (text) => hexToBgAnsi(colors.userMessage.background) + text + "\x1b[49m",
  );
}
export function updateTranscript(
  document: Container,
  state: Snapshot,
  view: View,
) {
  document.clear();
  const effort = sessionDisplayEffort(state);
  document.addChild(
    new Text(
      [
        accent("◈  ") + bold("Letta Code") + "  " + muted("v" + getVersion()),
        safeText(
          [state.agentName ?? "Connecting…", view.model ?? state.model, effort]
            .filter(Boolean)
            .join("   ·   "),
        ),
        muted(
          safeText(
            view.mode +
              "  ·  " +
              (state.device?.workingDirectory ??
                (view.mode === "Embedded" ? process.cwd() : "Connecting…")),
          ),
        ),
        accent("/model") +
          "  Choose model     " +
          accent("/agents") +
          "  Switch agent     " +
          accent("/help") +
          "  Commands",
      ].join("\n"),
      1,
      1,
    ),
  );
  const queued = new Set(state.queue.map((i) => i.clientMessageId));
  const grouped = new Set(state.notices.flatMap((n) => n.toolCallIds ?? []));
  const tasks = projectTaskTodos(
    state.rows.flatMap((row) =>
      row.kind === "tool_call" && isTaskCrudTool(row.toolName)
        ? [
            {
              id: row.key,
              name: row.toolName,
              argsText: row.rawArguments ?? JSON.stringify(row.toolInput),
              resultOk: !row.result?.isError,
              resultText: row.result?.content,
            },
          ]
        : [],
    ),
  );
  let next = 0;
  for (let i = 0; i <= state.rows.length; i++) {
    let n = state.notices[next];
    while (n && Math.min(n.index, state.committed) <= i) {
      const label = n.group
        ? n.group.agents
            .map(
              (a) =>
                accent(a.type) +
                "  " +
                safeText(a.description) +
                "  ·  " +
                a.status +
                "  ·  " +
                a.toolCount +
                " tools",
            )
            .join("\n")
        : safeText([n.input, n.text].filter(Boolean).join("\n"));
      document.addChild(new Text(label, 1, 0));
      n = state.notices[++next];
    }
    const row = state.rows[i];
    if (
      !row ||
      (row.kind === "user" && row.otid && queued.has(row.otid)) ||
      (row.kind === "tool_call" && grouped.has(row.toolCallId))
    )
      continue;
    const widget = renderRow(row, view, tasks.get(row.key));
    if (widget) document.addChild(widget);
  }
  for (const a of state.subagents ?? [])
    if (!a.toolCallId || !grouped.has(a.toolCallId))
      document.addChild(
        new Text(
          accent(a.type) +
            "  " +
            safeText(a.description) +
            "  ·  " +
            a.status +
            "  ·  " +
            a.maxToolCallsSeen +
            " tools",
          1,
          0,
        ),
      );
  for (const v of [state.commandOutput, state.error])
    if (v) document.addChild(new Text(safeText(v), 1, 0));
}
