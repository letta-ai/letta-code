import {
  formatArgsDisplay,
  parsePatchInput,
} from "@/cli/helpers/format-args-display";
import {
  formatMemoryReadSummary,
  summarizeMemoryRead,
} from "@/cli/helpers/memory-read-summary";
import type { TaskTodo } from "@/cli/helpers/task-tool-transcript";
import {
  getDisplayToolName,
  isFileEditTool,
  isFileReadTool,
  isFileWriteTool,
  isGlobTool,
  isMemoryReadTool,
  isMemoryTool,
  isPatchTool,
  isPlanTool,
  isSearchTool,
  isShellOutputTool,
  isShellTool,
  isTaskCrudTool,
  isTodoTool,
} from "@/cli/helpers/tool-name-mapping";
import { formatUnifiedExecOutputForTui } from "@/cli/helpers/unified-exec-output";
import type { ToolItem } from "@/tui/presenter";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { isRecord } from "@/utils/type-guards";

export type ToolPhase = "streaming" | "running" | "ok" | "error";

export type ToolFamily =
  | "shell"
  | "file_change"
  | "read"
  | "search"
  | "todo"
  | "task_list"
  | "question"
  | "memory"
  | "generic";

export type ToolHeader = {
  name: string;
  args: string;
  command?: string;
  family: ToolFamily;
  phase: ToolPhase;
};

export type ChecklistRow = { text: string; state: "done" | "active" | "open" };

export function toolPhase(item: ToolItem): ToolPhase {
  const { row } = item;
  if (row.result) return row.result.isError ? "error" : "ok";
  if (row.status === "streaming") return "streaming";
  return item.live ? "running" : "ok";
}

export function toolFamily(name: string): ToolFamily {
  const display = getDisplayToolName(name);
  if (name === "AskUserQuestion") return "question";
  if (isShellTool(name)) return "shell";
  if (isFileEditTool(name) || isFileWriteTool(name) || isPatchTool(name))
    return "file_change";
  if (isTodoTool(name, display) || isPlanTool(name, display)) return "todo";
  if (isTaskCrudTool(name)) return "task_list";
  if (isMemoryTool(name)) return "memory";
  if (isFileReadTool(name)) return "read";
  if (isSearchTool(name) || isGlobTool(name)) return "search";
  return "generic";
}

export function toolHeader(item: ToolItem): ToolHeader {
  const { row, input } = item;
  const family = toolFamily(row.toolName);
  const phase = toolPhase(item);
  let name = getDisplayToolName(row.toolName);
  let args = "";
  let command: string | undefined;
  if (!item.inputComplete) args = "(…)";
  else {
    const formatted = formatArgsDisplay(JSON.stringify(input), row.toolName);
    args = sanitizeLine(formatted.display);
    if (formatted.displayName) name = formatted.displayName;
    if (formatted.shellSemantic) {
      name = formatted.shellSemantic.label;
      if (
        formatted.shellSemantic.kind === "run" &&
        typeof input.description !== "string"
      ) {
        command = sanitizeText(formatted.shellSemantic.rawCommand);
        args = "";
      }
    }
  }
  if (isPatchTool(row.toolName)) {
    const patch = parsePatchInput(
      typeof input.input === "string" ? input.input : "",
    );
    if (patch) {
      name =
        patch.kind === "add"
          ? "Write"
          : patch.kind === "delete"
            ? "Delete"
            : "Update";
      args = sanitizeLine(patch.path);
    }
  }
  if (family === "question") {
    args = "";
    name =
      phase === "ok" && row.result
        ? row.result.content.includes('"ask_user_question"')
          ? "Questions posted"
          : "User answered Letta Code's questions:"
        : "Asking user questions...";
  }
  return { name: sanitizeLine(name), args, command, family, phase };
}

export function checklistRows(item: ToolItem): ChecklistRow[] | undefined {
  const family = toolFamily(item.row.toolName);
  if (family === "task_list")
    return (item.todos ?? []).map((todo: TaskTodo) => ({
      text: sanitizeLine(todo.content),
      state:
        todo.status === "completed"
          ? "done"
          : todo.status === "in_progress"
            ? "active"
            : "open",
    }));
  if (family !== "todo") return undefined;
  const entries = Array.isArray(item.input.todos)
    ? item.input.todos
    : Array.isArray(item.input.plan)
      ? item.input.plan
      : [];
  return entries.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const text = entry.content ?? entry.step ?? entry.description;
    if (typeof text !== "string") return [];
    return [
      {
        text: sanitizeLine(text),
        state:
          entry.status === "completed"
            ? ("done" as const)
            : entry.status === "in_progress"
              ? ("active" as const)
              : ("open" as const),
      },
    ];
  });
}

export function questionAnswers(result: string): [string, string][] {
  return [...result.matchAll(/"([^"]+)"="([^"]*)"/g)].map((match) => [
    sanitizeLine(match[1]),
    sanitizeLine(match[2]),
  ]);
}

function unwrapResult(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (typeof parsed.message === "string") return parsed.message;
      if (typeof parsed.error === "string") return parsed.error;
    }
  } catch {}
  return text;
}

export function toolResultText(item: ToolItem): string {
  const content = item.row.result?.content ?? "";
  const name = item.row.toolName;
  const text =
    isShellTool(name) || isShellOutputTool(name)
      ? formatUnifiedExecOutputForTui(content, { hideEmptyCompletion: true })
      : unwrapResult(content);
  return sanitizeText(text).replace(/\n+$/, "");
}

export function countSummary(item: ToolItem): string | undefined {
  const result = item.row.result;
  if (!result || result.isError) return undefined;
  if (isMemoryReadTool(item.row.toolName)) {
    const summary = summarizeMemoryRead(unwrapResult(result.content));
    return summary ? sanitizeLine(formatMemoryReadSummary(summary)) : undefined;
  }
  const family = toolFamily(item.row.toolName);
  const lines = result.content.split("\n").filter((line) => line.trim());
  if (family === "read") {
    if (result.content.startsWith("[Image: ")) return "Read **1** image";
    return `Read **${lines.length}** line${lines.length === 1 ? "" : "s"}`;
  }
  if (family === "search") {
    if (/^no (files|matches)/i.test(result.content.trim()) || !lines.length)
      return "Found **0** matches";
    return `Found **${lines.length}** line${lines.length === 1 ? "" : "s"}`;
  }
  return undefined;
}
