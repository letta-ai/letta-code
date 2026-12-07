export type MemoryReadSummary =
  | { kind: "file"; lineCount: number }
  | {
      kind: "directory";
      hasIndex: boolean;
      files: number;
      dirs: number;
      shown?: number;
      total?: number;
    };

const OPEN_RE = /^<memory_content\b[^>]*>\n?/;
const CLOSE = "</memory_content>";
const TRAILING_REMINDER_RE =
  /(<\/memory_content>)\s*<system-reminder>(?:(?!<\/?memory_content\b)[\s\S])*<\/system-reminder>$/;
const DIRECTORY_FOOTER = "\n\nMemory directory: ";
const DIRECTORY_PATHS_NOTE =
  "\nPaths in this memory are relative to the memory directory.";
const FILE_NOTICE_RE =
  /\n\n(?:\[(?:File truncated: |Some lines exceeded |Use Read with offset |Full file: )[^\n]*\](?:\n\n|$))+$/;

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function summarizeMemoryRead(
  resultText: string,
): MemoryReadSummary | null {
  const trimmed = resultText.trim().replace(TRAILING_REMINDER_RE, "$1");
  const open = OPEN_RE.exec(trimmed);
  if (!open || !trimmed.endsWith(CLOSE)) return null;
  const body = trimmed.slice(open[0].length, -CLOSE.length).replace(/\n$/, "");

  const footerIndex = body.lastIndexOf(DIRECTORY_FOOTER);
  if (footerIndex !== -1 && body.includes(DIRECTORY_PATHS_NOTE, footerIndex)) {
    const head = body.slice(0, footerIndex);
    const tail = body.slice(footerIndex);
    const truncated =
      /\[Output truncated: showing ([\d,]+) of ([\d,]+) entries\.\]/.exec(tail);
    return {
      kind: "directory",
      hasIndex: !/^<note>No [^<]* index in this directory\.<\/note>$/.test(
        head.trim(),
      ),
      files: tail.match(/^ {2}<file\b/gm)?.length ?? 0,
      dirs: tail.match(/^ {2}<directory\b/gm)?.length ?? 0,
      ...(truncated?.[1] && truncated[2]
        ? {
            shown: Number(truncated[1].replace(/,/g, "")),
            total: Number(truncated[2].replace(/,/g, "")),
          }
        : {}),
    };
  }

  const content = body.replace(FILE_NOTICE_RE, "");
  return {
    kind: "file",
    lineCount: content ? content.split("\n").length : 0,
  };
}

export function formatMemoryReadSummary(summary: MemoryReadSummary): string {
  if (summary.kind === "file") {
    return `Read ${plural(summary.lineCount, "line", "lines")}`;
  }
  const parts: string[] = [];
  if (summary.files) parts.push(plural(summary.files, "file", "files"));
  if (summary.dirs) parts.push(plural(summary.dirs, "dir", "dirs"));
  let text: string;
  if (summary.hasIndex) {
    text = parts.length ? `Read index + ${parts.join(", ")}` : "Read index";
  } else {
    text = parts.length ? `Read ${parts.join(", ")}` : "Empty memory directory";
  }
  if (summary.shown !== undefined && summary.total !== undefined) {
    text += ` (showing ${summary.shown} of ${summary.total})`;
  }
  return text;
}
