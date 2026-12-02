import { generateDiffString } from "@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js";
import { renderDiff } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/diff.js";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { type Component, Text, type TUI } from "@earendil-works/pi-tui";
import type { TranscriptToolCallRow } from "@letta-ai/letta-agent-sdk";
import {
  formatArgsDisplay,
  parsePatchInput,
  parsePatchOperations,
} from "@/cli/helpers/format-args-display";
import {
  formatMemoryReadSummary,
  summarizeMemoryRead,
} from "@/cli/helpers/memory-read-summary";
import * as names from "@/cli/helpers/tool-name-mapping";
import { formatUnifiedExecOutputForTui } from "@/cli/helpers/unified-exec-output";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { type Paint, theme } from "@/tui/theme";
import { isRecord } from "@/utils/type-guards";

export type ToolView = {
  row: TranscriptToolCallRow;
  input: Record<string, unknown>;
  complete: boolean;
  live: boolean;
  expanded: boolean;
  pending?: boolean;
  previews?: readonly unknown[];
};

const str = (value: unknown) => (typeof value === "string" ? value : "");

export function isFileChangeTool(name: string): boolean {
  const { isFileEditTool, isFileWriteTool, isPatchTool } = names;
  return isFileEditTool(name) || isFileWriteTool(name) || isPatchTool(name);
}

export function rawDiff(
  tool: string,
  input: Record<string, unknown>,
  previews?: readonly unknown[],
): string[] {
  const preview = previews?.filter(isRecord).flatMap((file) => {
    if (file.mode !== "advanced" || !Array.isArray(file.hunks))
      return typeof file.reason === "string"
        ? [str(file.fileName), file.reason]
        : [];
    const rows = file.hunks.filter(isRecord).flatMap((hunk) => {
      if (!Array.isArray(hunk.lines)) return [];
      let old = Number(hunk.oldStart),
        next = Number(hunk.newStart);
      return hunk.lines.filter(isRecord).map((line) => {
        const content = str(line.content);
        if (line.type === "remove") return `-${old++} ${content}`;
        if (line.type === "add") return `+${next++} ${content}`;
        old++;
        return ` ${next++} ${content}`;
      });
    });
    return rows.length ? [str(file.fileName), ...rows] : [];
  });
  if (preview?.length) return preview;
  const ops = parsePatchOperations(str(input.input ?? input.patch));
  if (names.isPatchTool(tool))
    return ops.flatMap((op) => {
      if (op.kind === "delete") return [`@ ${op.path} (deleted)`];
      const lines = op.patchLines.map((line) =>
        line.trim() === "@@" ? "     ..." : line.replace(/^([+-])/, "$1 "),
      );
      return ops.length > 1 ? [`@ ${op.path}`, ...lines] : lines;
    });
  const edits = names.isFileWriteTool(tool)
    ? [{ new_string: input.content ?? input.contents }]
    : Array.isArray(input.edits)
      ? input.edits.filter(isRecord)
      : [input];
  return edits.flatMap((edit) => {
    const before = str(edit.old_string ?? edit.old_str ?? edit.oldString);
    const after = str(edit.new_string ?? edit.new_str ?? edit.newString);
    const diff = generateDiffString(before, after).diff;
    return diff ? diff.split("\n") : [];
  });
}

export function paintDiff(lines: readonly string[]): string[] {
  return renderDiff(lines.map(sanitizeText).join("\n")).split("\n");
}

export function clip(lines: string[], limit: number, expanded = false) {
  if (lines.length <= limit) return lines;
  const hint = expanded ? "" : " (ctrl+o to expand)";
  const more = theme.faint(`… +${lines.length - limit} lines${hint}`);
  return [...lines.slice(0, limit), more];
}

function header({ row, input, complete }: ToolView): string {
  const tool = row.toolName;
  let name = names.getDisplayToolName(tool);
  let args = "(…)";
  if (complete) {
    const shown = formatArgsDisplay(JSON.stringify(input), tool);
    const shell = shown.shellSemantic;
    if (shell?.kind === "run" && typeof input.description !== "string")
      return `${theme.bold("$")} ${sanitizeText(shell.rawCommand)}`;
    name = shell?.label ?? shown.displayName ?? name;
    args = sanitizeLine(shown.display);
  }
  if (names.isPatchTool(tool)) {
    const paths = [
      ...new Set(
        parsePatchOperations(str(input.input ?? input.patch)).map(
          (op) => op.path,
        ),
      ),
    ];
    if (paths.length > 1)
      return (
        theme.bold(`Patch ${paths.length} files`) +
        theme.dim(` (${paths.map(sanitizeLine).join(", ")})`)
      );
  }
  const patch = names.isPatchTool(tool) && parsePatchInput(str(input.input));
  if (patch) {
    name = { add: "Write", delete: "Delete", update: "Update" }[patch.kind];
    args = sanitizeLine(patch.path);
  }
  if (args.toLowerCase().startsWith(`${name.toLowerCase()} `))
    args = args.slice(name.length + 1);
  const title = names.isMemoryTool(tool) ? theme.accentBold : theme.bold;
  return `${title(sanitizeLine(name))} ${theme.dim(args)}`;
}

function unwrap(text: string): string {
  if (!text.trimStart().startsWith("{")) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed))
      return str(parsed.message) || str(parsed.error) || text;
  } catch {}
  return text;
}

function memorySummary(tool: string, content: string): string | undefined {
  if (!names.isMemoryReadTool(tool)) return undefined;
  const summary = summarizeMemoryRead(unwrap(content));
  return summary ? sanitizeLine(formatMemoryReadSummary(summary)) : undefined;
}

function body(view: ToolView, isError: boolean): string[] {
  const { row, expanded } = view;
  const { toolName: tool, result } = row;
  const note = view.pending ? [theme.warning("⧗ Awaiting approval")] : [];
  const content = result?.content ?? "";
  const shell = names.isShellTool(tool) || names.isShellOutputTool(tool);
  const text = sanitizeText(
    shell
      ? formatUnifiedExecOutputForTui(content, { hideEmptyCompletion: true })
      : unwrap(content),
  ).trimEnd();
  const output = (style: Paint) => {
    const lines = text ? text.split("\n") : [];
    const shown = expanded ? lines : lines.map((line) => line.slice(0, 400));
    return clip(shown.map(style), expanded ? 200 : 3, expanded);
  };
  if (isError) return output(theme.error);
  const changes = isFileChangeTool(tool) && view.complete;
  const diff = changes
    ? paintDiff(rawDiff(tool, view.input, view.previews))
    : [];
  if (diff.length)
    return [...note, ...clip(diff, expanded ? 200 : 40, expanded)];
  if (!result)
    return note.length || !view.live || !shell ? note : [theme.dim("Running…")];
  const count = expanded ? undefined : memorySummary(tool, content);
  return count ? [theme.dim(count)] : output(theme.dim);
}

export function toolPanel(view: ToolView, tui: TUI): Component {
  const { row } = view;
  const shell =
    names.isShellTool(row.toolName) || names.isShellOutputTool(row.toolName);
  const isError =
    !!row.result?.isError ||
    (shell &&
      /^Exit code:\s*[1-9]\d*\b/im.test(
        formatUnifiedExecOutputForTui(row.result?.content ?? ""),
      ));
  const lines = body(view, isError);
  const component = new ToolExecutionComponent(
    row.toolName,
    row.toolCallId,
    view.input,
    { showImages: false },
    {
      renderCall: () =>
        new Text(
          [header(view), ...(!row.result ? lines : [])].join("\n"),
          0,
          0,
        ),
      renderResult: () => new Text(lines.join("\n"), 0, 0),
    },
    tui,
    "",
  );
  component.setExpanded(view.expanded);
  if (view.complete) component.setArgsComplete();
  if (row.result)
    component.updateResult({
      content: [{ type: "text", text: sanitizeText(row.result.content) }],
      isError,
    });
  return component;
}
