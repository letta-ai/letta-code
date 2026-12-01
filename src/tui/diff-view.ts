import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { AdvancedDiffSuccess, AdvancedHunk } from "@/cli/helpers/diff";
import { parsePatchToAdvancedDiff } from "@/cli/helpers/diff";
import { parsePatchOperations } from "@/cli/helpers/format-args-display";
import { sessionDiff } from "@/cli/helpers/session-diff";
import {
  highlightCode,
  languageFromPath,
  type StyledSpan,
} from "@/cli/helpers/syntax-highlight";
import {
  isFileEditTool,
  isFileWriteTool,
  isPatchTool,
} from "@/cli/helpers/tool-name-mapping";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { theme } from "@/tui/theme";
import type { DiffPreview } from "@/types/protocol_v2";

const HIGHLIGHT_MAX_LINES = 2000;

export type FileDiff =
  | { fileName: string; diff: AdvancedDiffSuccess }
  | { fileName: string; note: string };

export function spansToAnsi(spans: readonly StyledSpan[]): string {
  return spans.map((span) => theme.hex(span.color, span.text)).join("");
}

function pad(line: string, width: number): string {
  return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}

function highlightHunk(hunk: AdvancedHunk, language: string | undefined) {
  if (!language || hunk.lines.length > HIGHLIGHT_MAX_LINES) return undefined;
  const code = hunk.lines.map((line) => sanitizeText(line.raw.slice(1)));
  const spans = highlightCode(code.join("\n"), language);
  return spans?.length === code.length ? spans : undefined;
}

export function renderDiffLines(diff: AdvancedDiffSuccess, width: number) {
  const language = languageFromPath(diff.fileName);
  let maxLine = 1;
  for (const hunk of diff.hunks)
    maxLine = Math.max(
      maxLine,
      hunk.oldStart + hunk.lines.length,
      hunk.newStart + hunk.lines.length,
    );
  const gutter = String(maxLine).length;
  const textWidth = Math.max(8, width - gutter - 3);
  const out: string[] = [];
  for (const [hunkIndex, hunk] of diff.hunks.entries()) {
    if (hunkIndex > 0) out.push(theme.faint(`${" ".repeat(gutter)} ⋯`));
    const spans = highlightHunk(hunk, language);
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const [index, line] of hunk.lines.entries()) {
      const marker = line.raw[0];
      if (marker === "\\") continue;
      const kind =
        marker === "+" ? "add" : marker === "-" ? "remove" : "context";
      const number = kind === "remove" ? oldLine : newLine;
      if (kind !== "add") oldLine++;
      if (kind !== "remove") newLine++;
      const text = spans?.[index]
        ? spansToAnsi(spans[index])
        : sanitizeText(line.raw.slice(1));
      const wrapped = wrapTextWithAnsi(text, textWidth);
      for (const [part, segment] of (wrapped.length
        ? wrapped
        : [""]
      ).entries()) {
        const label =
          part === 0 ? String(number).padStart(gutter) : " ".repeat(gutter);
        const symbol =
          part > 0
            ? " "
            : kind === "add"
              ? theme.success("+")
              : kind === "remove"
                ? theme.error("-")
                : " ";
        const row = pad(`${theme.faint(label)} ${symbol} ${segment}`, width);
        out.push(
          kind === "add"
            ? theme.bg("addedBg", row)
            : kind === "remove"
              ? theme.bg("removedBg", row)
              : row,
        );
      }
    }
  }
  return out;
}

export function previewDiffs(previews: readonly DiffPreview[]): FileDiff[] {
  return previews.map((preview) =>
    preview.mode === "advanced"
      ? { fileName: sanitizeLine(preview.fileName), diff: sessionDiff(preview) }
      : {
          fileName: sanitizeLine(preview.fileName),
          note: sanitizeLine(preview.reason),
        },
  );
}

function linesDiff(
  fileName: string,
  removed: string,
  added: string,
): AdvancedDiffSuccess {
  const lines = [
    ...(removed
      ? removed.split("\n").map((line) => ({ raw: `-${line}` }))
      : []),
    ...(added ? added.split("\n").map((line) => ({ raw: `+${line}` })) : []),
  ];
  return {
    mode: "advanced",
    fileName,
    oldStr: "",
    newStr: "",
    hunks: [{ oldStart: 1, newStart: 1, lines }],
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function argumentDiffs(
  toolName: string,
  input: Record<string, unknown>,
): FileDiff[] {
  if (isPatchTool(toolName)) {
    return parsePatchOperations(text(input.input ?? input.patch)).map(
      (operation) => {
        const fileName = sanitizeLine(operation.path);
        if (operation.kind === "delete")
          return { fileName, note: "File will be deleted" };
        const diff = parsePatchToAdvancedDiff(
          operation.patchLines,
          operation.path,
        );
        return diff
          ? { fileName, diff }
          : {
              fileName,
              diff:
                operation.kind === "add"
                  ? linesDiff(fileName, "", operation.content)
                  : linesDiff(
                      fileName,
                      operation.oldString,
                      operation.newString,
                    ),
            };
      },
    );
  }
  const fileName = sanitizeLine(
    text(input.file_path ?? input.path ?? input.filePath),
  );
  if (isFileWriteTool(toolName))
    return [
      {
        fileName,
        diff: linesDiff(fileName, "", text(input.content ?? input.contents)),
      },
    ];
  if (isFileEditTool(toolName)) {
    const edits = Array.isArray(input.edits) ? input.edits : [input];
    return edits.flatMap((edit) => {
      if (typeof edit !== "object" || edit === null) return [];
      const record = edit as Record<string, unknown>;
      return [
        {
          fileName,
          diff: linesDiff(
            fileName,
            text(record.old_string ?? record.old_str ?? record.oldString),
            text(record.new_string ?? record.new_str ?? record.newString),
          ),
        },
      ];
    });
  }
  return [];
}

export function diffStats(diffs: readonly FileDiff[]) {
  let added = 0;
  let removed = 0;
  for (const entry of diffs) {
    if (!("diff" in entry)) continue;
    for (const hunk of entry.diff.hunks)
      for (const line of hunk.lines) {
        if (line.raw.startsWith("+")) added++;
        else if (line.raw.startsWith("-")) removed++;
      }
  }
  return { added, removed };
}

export function renderFileDiffs(
  diffs: readonly FileDiff[],
  width: number,
): string[] {
  const out: string[] = [];
  for (const entry of diffs) {
    if (diffs.length > 1 || !("diff" in entry))
      out.push(theme.bold(entry.fileName));
    if ("diff" in entry) out.push(...renderDiffLines(entry.diff, width));
    else out.push(theme.dim(entry.note));
  }
  return out;
}
