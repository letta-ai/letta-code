import { Box, type Component, Text } from "@earendil-works/pi-tui";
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
import { type Paint, type ThemeColor, theme } from "@/tui/theme";
import { isRecord } from "@/utils/type-guards";

export type ToolView = {
  row: TranscriptToolCallRow;
  input: Record<string, unknown>;
  complete: boolean;
  live: boolean;
  expanded: boolean;
  pending?: boolean;
};

const str = (value: unknown) => (typeof value === "string" ? value : "");

export function isFileChangeTool(name: string): boolean {
  const { isFileEditTool, isFileWriteTool, isPatchTool } = names;
  return isFileEditTool(name) || isFileWriteTool(name) || isPatchTool(name);
}

export function rawDiff(
  tool: string,
  input: Record<string, unknown>,
): string[] {
  const ops = parsePatchOperations(str(input.input ?? input.patch));
  if (names.isPatchTool(tool))
    return ops.flatMap((op) => {
      if (op.kind === "delete") return [`@ ${op.path} (deleted)`];
      return ops.length > 1
        ? [`@ ${op.path}`, ...op.patchLines]
        : op.patchLines;
    });
  const side = (text: unknown, mark: string) =>
    str(text)
      ? str(text)
          .split("\n")
          .map((line) => mark + line)
      : [];
  const edits = names.isFileWriteTool(tool)
    ? [{ new_string: input.content ?? input.contents }]
    : Array.isArray(input.edits)
      ? input.edits.filter(isRecord)
      : [input];
  return edits.flatMap((edit) => [
    ...side(edit.old_string ?? edit.old_str ?? edit.oldString, "-"),
    ...side(edit.new_string ?? edit.new_str ?? edit.newString, "+"),
  ]);
}

export function paintDiff(lines: readonly string[]): string[] {
  return lines.map((raw) => {
    const line = sanitizeText(raw);
    if (raw.startsWith("@ ")) return theme.bold(line.slice(2));
    const style = { "+": theme.success, "-": theme.error }[raw[0] ?? ""];
    return (style ?? theme.dim)(line);
  });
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

function body(view: ToolView): string[] {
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
  if (result?.isError) return output(theme.error);
  const changes = isFileChangeTool(tool) && view.complete;
  const diff = changes ? paintDiff(rawDiff(tool, view.input)) : [];
  if (diff.length)
    return [...note, ...clip(diff, expanded ? 200 : 40, expanded)];
  if (!result)
    return note.length || !view.live || !shell ? note : [theme.dim("Running…")];
  const count = expanded ? undefined : memorySummary(tool, content);
  return count ? [theme.dim(count)] : output(theme.dim);
}

export function panel(lines: string[], tint: ThemeColor): Component {
  const box = new Box(1, 1, (text) => theme.bg(tint, text));
  box.addChild(new Text(lines.join("\n"), 0, 0));
  return box;
}

export function toolPanel(view: ToolView): Component {
  const { result, status } = view.row;
  const pending = !result && (view.live || status === "streaming");
  const tint = result?.isError
    ? "errorBg"
    : pending
      ? "pendingBg"
      : "successBg";
  return panel([header(view), ...body(view)], tint);
}
