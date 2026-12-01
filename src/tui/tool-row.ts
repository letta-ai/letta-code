import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { CLI_GLYPHS } from "@/cli/helpers/glyphs";
import { highlightCommand } from "@/cli/helpers/syntax-highlight";
import {
  argumentDiffs,
  diffStats,
  type FileDiff,
  renderFileDiffs,
  spansToAnsi,
} from "@/tui/diff-view";
import type { ToolItem } from "@/tui/presenter";
import { clipLines } from "@/tui/sanitize";
import { theme } from "@/tui/theme";
import {
  checklistRows,
  countSummary,
  questionAnswers,
  type ToolHeader,
  toolHeader,
  toolResultText,
} from "@/tui/tool-summary";

const RESULT_PREFIX = `  ${CLI_GLYPHS.result}  `;
const RESULT_INDENT = "     ";
const COLLAPSED_LINES = 3;
const EXPANDED_LINES = 200;
const DIFF_COLLAPSED_LINES = 40;
const COMMAND_LINES = 2;

export type ToolRenderOptions = {
  expanded: boolean;
  serverDiffs?: FileDiff[];
};

function accentBoldMarkup(text: string): string {
  return text
    .split(/(\*\*[^*]+\*\*)/)
    .map((part) =>
      part.startsWith("**") && part.endsWith("**")
        ? theme.bold(part.slice(2, -2))
        : part,
    )
    .join("");
}

function dot(header: ToolHeader): string {
  if (header.phase === "error") return theme.error(CLI_GLYPHS.bullet);
  if (header.phase === "ok") return theme.success(CLI_GLYPHS.bullet);
  return theme.dim(CLI_GLYPHS.bullet);
}

function headerLines(header: ToolHeader, width: number): string[] {
  const name =
    header.family === "memory"
      ? theme.accentBold(header.name)
      : theme.bold(header.name);
  const lead = `${dot(header)} ${name}`;
  if (header.command) {
    const highlighted = highlightCommand(header.command);
    const room = Math.max(8, width - visibleWidth(lead) - 1);
    const first = truncateToWidth(spansToAnsi(highlighted[0] ?? []), room, "…");
    const lines = [`${lead} ${first}`];
    for (const spans of highlighted.slice(1, COMMAND_LINES))
      lines.push(
        `  ${theme.faint(CLI_GLYPHS.continuation)}  ${truncateToWidth(spansToAnsi(spans), Math.max(8, width - 5), "…")}`,
      );
    if (highlighted.length > COMMAND_LINES)
      lines.push(
        theme.faint(
          `${RESULT_INDENT}… +${highlighted.length - COMMAND_LINES} more lines`,
        ),
      );
    return lines;
  }
  if (!header.args) return [lead];
  const room = Math.max(8, width - visibleWidth(lead) - 1);
  return [
    `${lead} ${theme.dim(truncateToWidth(header.args, room * 2 - 4, "…"))}`,
  ]
    .flatMap((line) => wrapTextWithAnsi(line, width))
    .slice(0, 2);
}

function prefixed(lines: string[], width: number): string[] {
  const room = Math.max(8, width - RESULT_INDENT.length);
  return lines
    .flatMap((line) => wrapTextWithAnsi(line, room))
    .map(
      (line, index) =>
        (index === 0 ? theme.faint(RESULT_PREFIX) : RESULT_INDENT) + line,
    );
}

function textResult(
  item: ToolItem,
  width: number,
  options: ToolRenderOptions,
  error: boolean,
): string[] {
  const text = toolResultText(item);
  if (!text) return [];
  const limit = options.expanded ? EXPANDED_LINES : COLLAPSED_LINES;
  const { lines, hidden } = clipLines(text, limit);
  const room = Math.max(8, width - RESULT_INDENT.length);
  const styled = lines.map((line) => {
    const clipped = options.expanded
      ? line
      : truncateToWidth(line, room * 2, "…");
    return error ? theme.error(clipped) : theme.dim(clipped);
  });
  const out = prefixed(styled, width);
  if (hidden > 0)
    out.push(
      theme.faint(
        `${RESULT_INDENT}… +${hidden} lines${options.expanded ? "" : " (ctrl+o to expand)"}`,
      ),
    );
  return out;
}

function diffResult(
  item: ToolItem,
  width: number,
  options: ToolRenderOptions,
): string[] {
  const diffs = options.serverDiffs?.length
    ? options.serverDiffs
    : argumentDiffs(item.row.toolName, item.input);
  if (!diffs.length) return [];
  const { added, removed } = diffStats(diffs);
  const summary = accentBoldMarkup(
    `**${added}** addition${added === 1 ? "" : "s"} and **${removed}** removal${removed === 1 ? "" : "s"}`,
  );
  const inner = Math.max(12, width - 4);
  const body = renderFileDiffs(diffs, inner);
  const limit = options.expanded ? EXPANDED_LINES : DIFF_COLLAPSED_LINES;
  const shown = body.slice(0, limit).map((line) => `    ${line}`);
  const out = [theme.faint(RESULT_PREFIX) + summary, ...shown];
  if (body.length > limit)
    out.push(
      theme.faint(
        `${RESULT_INDENT}… +${body.length - limit} lines${options.expanded ? "" : " (ctrl+o to expand)"}`,
      ),
    );
  return out;
}

function checklist(item: ToolItem, width: number): string[] | undefined {
  const rows = checklistRows(item);
  if (!rows) return undefined;
  if (!rows.length)
    return item.row.result
      ? [theme.faint(RESULT_PREFIX) + theme.dim("No tasks")]
      : [];
  return prefixed(
    rows.map((row) =>
      row.state === "done"
        ? theme.accent(`☒ ${theme.strikethrough(row.text)}`)
        : row.state === "active"
          ? theme.accentBold(`☐ ${row.text}`)
          : `☐ ${row.text}`,
    ),
    width,
  );
}

export function renderToolRow(
  item: ToolItem,
  width: number,
  options: ToolRenderOptions,
): string[] {
  const header = toolHeader(item);
  const lines = headerLines(header, width);
  if (item.approval === "pending") {
    lines.push(
      `${RESULT_INDENT}${theme.warning("⧗")} ${theme.dim("Awaiting approval")}`,
    );
    return lines;
  }
  if (item.approval === "current" && !item.row.result) {
    lines.push(
      `${RESULT_INDENT}${theme.warning("⧗")} ${theme.dim("Waiting for your decision below")}`,
    );
    return lines;
  }
  const list = checklist(item, width);
  if (list) return [...lines, ...list];
  const result = item.row.result;
  if (!result) {
    if (header.phase === "running" && header.family === "shell")
      lines.push(theme.faint(RESULT_PREFIX) + theme.dim("Running…"));
    return lines;
  }
  if (result.isError)
    return [...lines, ...textResult(item, width, options, true)];
  if (header.family === "question") {
    const answers = questionAnswers(result.content);
    return [
      ...lines,
      ...prefixed(
        answers.map(
          ([question, answer]) =>
            `${theme.dim("·")} ${question} ${theme.dim("→")} ${answer}`,
        ),
        width,
      ),
    ];
  }
  if (header.family === "file_change") {
    const diff = diffResult(item, width, options);
    if (diff.length) return [...lines, ...diff];
  }
  const count = countSummary(item);
  if (count && !options.expanded)
    return [...lines, theme.faint(RESULT_PREFIX) + accentBoldMarkup(count)];
  return [...lines, ...textResult(item, width, options, false)];
}
