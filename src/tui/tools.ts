import { generateDiffString } from "@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js";
import { createShellRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/bash.js";
import { findRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/find.js";
import { grepRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/grep.js";
import { lsRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/ls.js";
import { readRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/read.js";
import { writeRenderers } from "@earendil-works/pi-coding-agent/dist/core/tools/renderers/write.js";
import { renderDiff } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/diff.js";
import {
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import {
  type Component,
  Container,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import type { TranscriptToolCallRow } from "@letta-ai/letta-agent-sdk";
import {
  formatArgsDisplay,
  parsePatchOperations,
} from "@/cli/helpers/format-args-display";
import {
  formatMemoryReadSummary,
  summarizeMemoryRead,
} from "@/cli/helpers/memory-read-summary";
import * as names from "@/cli/helpers/tool-name-mapping";
import { formatUnifiedExecOutputForTui } from "@/cli/helpers/unified-exec-output";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { theme } from "@/tui/theme";
import { isRecord } from "@/utils/type-guards";

export type ToolView = {
  row: TranscriptToolCallRow;
  input: Record<string, unknown>;
  complete: boolean;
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
  if (names.isPatchTool(tool) || tool === "memory_apply_patch") {
    const ops = parsePatchOperations(str(input.input ?? input.patch));
    if (ops.length || names.isPatchTool(tool))
      return ops.flatMap((op) => {
        if (op.kind === "delete") return [`@ ${op.path} (deleted)`];
        const lines = op.patchLines.map((line) =>
          line.trim() === "@@" ? "     ..." : line.replace(/^([+-])/, "$1 "),
        );
        return ops.length > 1 ? [`@ ${op.path}`, ...lines] : lines;
      });
  }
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

function clip(lines: string[], limit: number, expanded = false) {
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
    name = shown.displayName ?? name;
    args = sanitizeLine(shown.display);
  }
  if (names.isPatchTool(tool)) {
    const ops = parsePatchOperations(str(input.input ?? input.patch));
    const paths = [...new Set(ops.map((op) => op.path))];
    if (paths.length > 1)
      return (
        theme.bold(`Patch ${paths.length} files`) +
        theme.dim(` (${paths.map(sanitizeLine).join(", ")})`)
      );
    const patch = ops[0];
    if (patch) {
      name = { add: "Write", delete: "Delete", update: "Update" }[patch.kind];
      args = sanitizeLine(patch.path);
    }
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

const bash = createShellRenderers("$");

function rendererFor(view: ToolView): [ToolRenderers, Record<string, unknown>] {
  const {
    row: { toolName },
    input,
  } = view;
  const { pattern, path, offset, limit, glob } = input;
  const filePath = input.file_path ?? path;
  if (names.isFileReadTool(toolName) && toolName !== "ViewImage")
    return [readRenderers, { file_path: filePath, offset, limit }];
  if (names.isSearchTool(toolName))
    return [
      grepRenderers,
      {
        pattern: pattern ?? input.query,
        path: path ?? input.file_path,
        glob,
        limit: limit ?? input.head_limit,
      },
    ];
  if (names.isGlobTool(toolName))
    return [findRenderers, { pattern, path: path ?? input.file_path, limit }];
  if (["LS", "ls", "ListDir", "list_dir"].includes(toolName))
    return [lsRenderers, { path: path ?? input.dir_path, limit }];

  const write = names.isFileWriteTool(toolName);
  if (write && !view.pending && !view.previews?.length)
    return [
      writeRenderers,
      { file_path: filePath, content: input.content ?? input.contents },
    ];

  const command = input.command ?? input.cmd;
  if (
    names.isShellTool(toolName) &&
    (typeof command === "string" || Array.isArray(command))
  )
    return [
      bash,
      {
        command: Array.isArray(command)
          ? command.filter((part) => typeof part === "string").join(" ")
          : command,
        timeout: typeof input.timeout === "number" ? input.timeout : undefined,
      },
    ];

  return [
    {
      renderCall: () => new Text(header(view), 0, 0),
      renderResult: names.isShellOutputTool(toolName)
        ? bash.renderResult
        : write
          ? writeRenderers.renderResult
          : undefined,
    },
    {},
  ];
}

export function toolPanel(view: ToolView, tui: TUI, cwd: string): Component {
  const {
    row: { toolName, toolCallId, result },
    input,
  } = view;
  const [renderers, args] = rendererFor(view);
  for (const [key, value] of Object.entries(args)) {
    args[key] =
      typeof value === "string"
        ? sanitizeText(value)
        : typeof value === "number"
          ? value
          : undefined;
  }
  const shell = names.isShellOutputTool(toolName);
  const output = result?.content ?? "";
  const text = sanitizeText(
    shell
      ? formatUnifiedExecOutputForTui(output, { hideEmptyCompletion: true })
      : renderers === readRenderers && !result?.isError
        ? output
        : unwrap(output),
  );
  const isError =
    !!result?.isError || (shell && /^Exit code:\s*[1-9]\d*\b/im.test(text));
  const lines =
    view.complete &&
    !isError &&
    renderers !== writeRenderers &&
    (isFileChangeTool(toolName) || names.isMemoryTool(toolName))
      ? rawDiff(toolName, input, view.previews)
      : [];
  const diff = lines.length ? paintDiff(lines) : [];
  const preview = (expanded: boolean) =>
    clip(diff, expanded ? 200 : 40, expanded).join("\n");
  const summary =
    !isError && names.isMemoryReadTool(toolName)
      ? summarizeMemoryRead(text)
      : null;
  const renderCall = renderers.renderCall;
  const component = new ToolExecutionComponent(
    sanitizeLine(toolName),
    toolCallId,
    args,
    { showImages: false },
    {
      ...renderers,
      renderCall:
        renderCall && (view.pending || (!result && diff.length))
          ? (args, piTheme, context) => {
              const call = new Container();
              call.addChild(
                renderCall(args, piTheme, {
                  ...context,
                  lastComponent: undefined,
                }),
              );
              if (view.pending)
                call.addChild(
                  new Text(theme.warning("⧗ Awaiting approval"), 0, 0),
                );
              if (!result && diff.length)
                call.addChild(new Text(preview(context.expanded), 0, 0));
              return call;
            }
          : renderCall,
      renderResult: diff.length
        ? (_result, { expanded }) => new Text(preview(expanded), 0, 0)
        : summary
          ? (_result, { expanded }, piTheme) =>
              new Text(
                piTheme.fg(
                  "toolOutput",
                  expanded ? text : formatMemoryReadSummary(summary),
                ),
                0,
                0,
              )
          : renderers.renderResult,
    },
    tui,
    cwd,
  );
  component.setExpanded(view.expanded);
  if (view.complete) component.setArgsComplete();
  if (result)
    component.updateResult({ content: [{ type: "text", text }], isError });
  return component;
}
