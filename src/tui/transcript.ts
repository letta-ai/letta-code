import {
  type Component,
  type Container,
  Markdown,
  type MarkdownTheme,
  replaceControlCharacters,
  Text,
} from "@earendil-works/pi-tui";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import type { DiffPreview } from "@/types/protocol_v2";

const style = (code: number) => (s: string) =>
  "\x1b[" + code + "m" + s + "\x1b[0m";
const theme: MarkdownTheme = {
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
export function safeText(value: string) {
  return value
    .split("\n")
    .map((line) => replaceControlCharacters(line))
    .join("\n");
}
export function renderDiff(preview: DiffPreview) {
  return [
    preview.fileName,
    ...(preview.mode === "advanced"
      ? preview.hunks.flatMap((h) => [
          "@@ -" + h.oldStart + " +" + h.newStart + " @@",
          ...h.lines.map(
            (l) =>
              ({ add: "+", remove: "-", context: " " })[l.type] + l.content,
          ),
        ])
      : [preview.reason]),
  ].join("\n");
}
type Row = Snapshot["rows"][number];
const renderedRows = new WeakMap<Row, Component>();
function renderRow(row: Row) {
  const cached = renderedRows.get(row);
  if (cached) return cached;
  let component: Component;
  if (row.kind === "assistant")
    component = new Markdown(safeText(row.text), 1, 0, theme);
  else if (row.kind === "tool_call") {
    const args = row.rawArguments ?? JSON.stringify(row.toolInput);
    const title = [
      row.toolName,
      row.result?.isError ? "failed" : row.status,
    ].join(" · ");
    component = new Text(
      safeText([title, args, row.result?.content].filter(Boolean).join("\n")),
      1,
      0,
    );
  } else {
    const text =
      row.kind === "user" ? stripSystemReminders(row.text) : row.text;
    if (!text) return;
    component = new Text(
      safeText((row.kind === "user" ? "› " : "") + text),
      1,
      0,
    );
  }
  renderedRows.set(row, component);
  return component;
}
export function updateTranscript(document: Container, state: Snapshot) {
  document.clear();
  const queued = new Set(state.queue.map((item) => item.clientMessageId));
  let nextNotice = 0;
  for (let index = 0; index <= state.rows.length; index++) {
    let notice = state.notices[nextNotice];
    while (notice && Math.min(notice.index, state.committed) <= index) {
      document.addChild(
        new Text(
          safeText([notice.input, notice.text].filter(Boolean).join("\n")),
          1,
          0,
        ),
      );
      notice = state.notices[++nextNotice];
    }
    const row = state.rows[index];
    if (!row || (row.kind === "user" && row.otid && queued.has(row.otid)))
      continue;
    const widget = renderRow(row);
    if (widget) document.addChild(widget);
  }
  for (const value of [state.commandOutput, state.error])
    if (value) document.addChild(new Text(safeText(value), 1, 0));
}
