import * as pi from "@earendil-works/pi-tui";
import type { TranscriptToolCallRow } from "@letta-ai/letta-agent-sdk";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { formatArgsDisplay } from "@/cli/helpers/format-args-display";
import {
  formatMemoryReadSummary,
  summarizeMemoryRead,
} from "@/cli/helpers/memory-read-summary";
import { sessionDiff } from "@/cli/helpers/session-diff";
import * as tools from "@/cli/helpers/tool-name-mapping";
import { formatUnifiedExecOutputForTui } from "@/cli/helpers/unified-exec-output";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { markdownTheme, theme } from "@/tui/theme";
import type { DiffPreview } from "@/types/protocol_v2";
import { isRecord } from "@/utils/type-guards";
import { getVersion } from "@/version";
export function previewDiffs(previews: readonly DiffPreview[]) {
  return previews.flatMap((p) => [
    p.fileName,
    ...(p.mode === "advanced"
      ? sessionDiff(p).hunks.flatMap((h) => h.lines.map((l) => l.raw))
      : [p.reason]),
  ]);
}
export function argumentDiffs(
  tool: string,
  input: Record<string, unknown>,
): string[] {
  const mark = (prefix: string, value: unknown) =>
    typeof value === "string" && value
      ? value.split("\n").map((line) => prefix + line)
      : [];
  if (tools.isPatchTool(tool)) return mark("", input.input ?? input.patch);
  if (tools.isFileWriteTool(tool))
    return mark("+", input.content ?? input.contents);
  if (!tools.isFileEditTool(tool)) return [];
  return (Array.isArray(input.edits) ? input.edits : [input])
    .filter(isRecord)
    .flatMap((e) => [
      ...mark("-", e.old_string ?? e.old_str ?? e.oldString),
      ...mark("+", e.new_string ?? e.new_str ?? e.newString),
    ]);
}
export function renderFileDiffs(lines: readonly string[], width: number) {
  return lines.flatMap((line) =>
    pi
      .wrapTextWithAnsi(sanitizeText(line), Math.max(1, width))
      .map(
        line.startsWith("+")
          ? theme.success
          : line.startsWith("-")
            ? theme.error
            : theme.dim,
      ),
  );
}

export function toolPanel(
  row: TranscriptToolCallRow,
  input: Record<string, unknown>,
  expanded = false,
  diffs?: string[],
) {
  const tool = row.toolName;
  const fmt = formatArgsDisplay(JSON.stringify(input), tool);
  const shell = fmt.shellSemantic;
  const name = sanitizeLine(
    shell?.label ?? fmt.displayName ?? tools.getDisplayToolName(tool),
  );
  const args = sanitizeLine(
    shell?.kind === "run" ? shell.rawCommand : fmt.display,
  );
  const suffix = `${args} `.startsWith(`${name} `)
    ? args.slice(name.length).trimStart()
    : args;
  const completed = row.result?.isError ? "removedBg" : "addedBg";
  const bg = row.result ? completed : "userBg";
  const box = new pi.Box(1, 1, (line) => theme.bg(bg, line));
  box.addChild(
    new pi.Text([theme.bold(name), suffix].filter(Boolean).join(" "), 0, 0),
  );
  const lines = diffs ?? argumentDiffs(tool, input);
  if (lines.length && !row.result?.isError)
    box.addChild({
      invalidate() {},
      render: (width) =>
        renderFileDiffs(lines.slice(0, expanded ? 200 : 40), width),
    });
  else if (row.result) {
    let value = row.result.content;
    try {
      const parsed = JSON.parse(value);
      const detail = parsed?.message ?? parsed?.error;
      if (typeof detail === "string") value = detail;
    } catch {}
    if (tools.isMemoryReadTool(tool) && !row.result.isError && !expanded) {
      const summary = summarizeMemoryRead(value);
      if (summary) value = formatMemoryReadSummary(summary);
    } else if (tools.isShellTool(tool))
      value = formatUnifiedExecOutputForTui(value);
    const lines = sanitizeText(value)
      .split("\n")
      .slice(0, expanded ? 200 : 3);
    box.addChild(new pi.Text(lines.join("\n"), 0, 0));
  }
  return box;
}

export type ViewPrefs = {
  reasoningExpanded?: boolean;
  remindersExpanded?: boolean;
  toolsExpanded?: boolean;
};
const prose = new WeakMap<Snapshot["rows"][number], pi.Markdown>();
export function transcriptRows(
  state: Snapshot,
  view: ViewPrefs,
  approved: ReadonlyMap<string, Record<string, unknown>>,
  diffs: ReadonlyMap<string, string[]>,
): pi.Component[] {
  const children: pi.Component[] = [];
  const queued = new Set(state.queue.map((q) => q.clientMessageId));
  const notices = Map.groupBy(state.notices, (n) =>
    Math.min(state.committed, n.index),
  );
  const grouped = new Set(state.notices.flatMap((n) => n.toolCallIds ?? []));
  const text = (s: string) => children.push(new pi.Text(sanitizeText(s), 1, 0));
  const agent = (a: { description: string; status: string }) =>
    text(`${a.description} · ${a.status}`);
  for (let i = 0; i <= state.rows.length; i++) {
    for (const notice of notices.get(i) ?? []) {
      if (notice.group) notice.group.agents.forEach(agent);
      else text([notice.input, notice.text].filter(Boolean).join("\n"));
    }
    const row = state.rows[i];
    if (!row) continue;
    if (row.kind === "tool_call") {
      if (!grouped.has(row.toolCallId)) {
        const id = row.toolCallId;
        const args = approved.get(id) ?? row.toolInput;
        children.push(toolPanel(row, args, view.toolsExpanded, diffs.get(id)));
      }
    } else if (row.kind === "user") {
      if (i >= state.committed && row.otid && queued.has(row.otid)) continue;
      const box = new pi.Box(1, 1, (line) => theme.bg("selectedBg", line));
      const body = view.remindersExpanded
        ? row.text
        : stripSystemReminders(row.text);
      box.addChild(new pi.Text(sanitizeText(body), 0, 0));
      children.push(box);
    } else if (row.kind === "reasoning" && !view.reasoningExpanded)
      text("Thought · ctrl+t to expand");
    else {
      let markdown = prose.get(row);
      if (!markdown) {
        const style =
          row.kind === "reasoning"
            ? { italic: true, color: theme.dim }
            : undefined;
        markdown = new pi.Markdown(
          sanitizeText(row.text),
          1,
          0,
          markdownTheme,
          style,
        );
        prose.set(row, markdown);
      }
      children.push(markdown);
    }
  }
  state.subagents?.forEach(agent);
  if (state.commandOutput) text(state.commandOutput);
  if (state.error) text(state.error);
  return children;
}

export function renderWelcome(
  connection: string,
  notice: string | null | undefined,
  width: number,
) {
  return [
    theme.accent(" ▄▄▄ "),
    `${theme.accent("▐ ▪ ▌")}  Letta Code v${getVersion()} · ${connection}`,
    theme.accent(" ▀▀▀ "),
    theme.dim(
      "/ commands · @ files · shift+tab to cycle mode · ctrl+t thinking",
    ),
    ...(notice ? [theme.warning(sanitizeLine(notice))] : []),
  ].map((line) => pi.truncateToWidth(line, width));
}
