import { formatArgsDisplay } from "@/cli/helpers/format-args-display";
import { sessionDiff } from "@/cli/helpers/session-diff";
import {
  getDisplayToolName,
  isFileEditTool,
  isFileReadTool,
  isFileWriteTool,
  isMemoryTool,
  isPatchTool,
  isPlanTool,
  isShellTool,
  isTaskCrudTool,
  isTodoTool,
} from "@/cli/helpers/tool-name-mapping";
import type { DiffPreview } from "@/types/protocol_v2";
import { isRecord } from "@/utils/type-guards";
import { accent, muted, safeText } from "./style";

function diffLine(raw: string) {
  const color = raw.startsWith("+")
    ? "\x1b[32m"
    : raw.startsWith("-")
      ? "\x1b[31m"
      : raw.startsWith("@@")
        ? "\x1b[36m"
        : "";
  return color + safeText(raw) + (color ? "\x1b[39m" : "");
}
export function renderDiff(preview: DiffPreview) {
  if (preview.mode !== "advanced")
    return safeText(preview.fileName + " · " + preview.reason);
  return [
    accent(safeText(preview.fileName)),
    ...sessionDiff(preview).hunks.flatMap((h) => [
      diffLine("@@ -" + h.oldStart + " +" + h.newStart + " @@"),
      ...h.lines.map((l) => diffLine(l.raw)),
    ]),
  ].join("\n");
}
function changedLines(before: unknown, after: unknown) {
  return [
    [before, "-"],
    [after, "+"],
  ].flatMap(([value, prefix]) =>
    typeof value === "string" && value.length
      ? value.split("\n").map((line) => diffLine(prefix + line))
      : [],
  );
}
export function toolOutput(
  name: string,
  input: unknown,
  previews: readonly DiffPreview[] = [],
) {
  const args = isRecord(input) ? input : {};
  const formatted = formatArgsDisplay(JSON.stringify(args), name);
  let label = formatted.displayName ?? getDisplayToolName(name);
  let summary = formatted.display;
  let lines: string[] = [];
  if (isShellTool(name)) summary = String(args.command ?? args.cmd ?? summary);
  if (
    isMemoryTool(name) ||
    (isFileReadTool(name) &&
      /(?:^|\/)memory\//.test(String(args.file_path ?? args.path)))
  ) {
    label =
      isFileReadTool(name) || args.command === "view"
        ? "Read memory"
        : "Memory";
    summary = String(args.file_path ?? args.path ?? summary);
  }
  if (previews.length) lines = previews.map(renderDiff);
  else if (isFileEditTool(name) || name.toLowerCase() === "multiedit") {
    const edits = Array.isArray(args.edits) ? args.edits : [args];
    lines = edits
      .filter(isRecord)
      .flatMap((e) =>
        changedLines(e.old_string ?? e.old_str, e.new_string ?? e.new_str),
      );
  } else if (isFileWriteTool(name))
    lines = changedLines(undefined, args.content);
  else if (isPatchTool(name))
    lines = String(args.input ?? args.patch ?? "")
      .split("\n")
      .map(diffLine);
  if (isTodoTool(name) || isTaskCrudTool(name)) {
    const tasks = Array.isArray(args.todos) ? args.todos : [args];
    lines = tasks
      .filter(isRecord)
      .map(
        (t) =>
          (t.status === "completed"
            ? "✓ "
            : t.status === "in_progress"
              ? "◐ "
              : "○ ") +
          safeText(
            String(
              t.subject ?? t.content ?? t.description ?? t.taskId ?? "Task",
            ),
          ),
      );
  } else if (isPlanTool(name) && Array.isArray(args.plan))
    lines = args.plan
      .filter(isRecord)
      .map(
        (t) =>
          (t.status === "completed"
            ? "✓ "
            : t.status === "in_progress"
              ? "◐ "
              : "○ ") + safeText(String(t.step ?? t.content ?? "")),
      );
  else if (isPlanTool(name) && typeof args.plan === "string")
    lines = [safeText(args.plan)];
  else if (name === "AskUserQuestion" && Array.isArray(args.questions)) {
    lines = args.questions
      .filter(isRecord)
      .map(
        (q) =>
          safeText(String(q.question)) +
          (isRecord(args.answers)
            ? "  → " + safeText(String(args.answers[String(q.question)] ?? ""))
            : ""),
      );
  }
  return [accent(safeText(label)) + "  " + safeText(summary), ...lines].join(
    "\n",
  );
}
export function toolResult(text: string) {
  const lines = safeText(text).split("\n");
  return [
    ...lines.slice(0, 8),
    ...(lines.length > 8
      ? [muted("… " + (lines.length - 8) + " more lines")]
      : []),
  ].join("\n");
}
