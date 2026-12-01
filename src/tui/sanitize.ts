import { stripTerminalSequences } from "@earendil-works/pi-tui";

const CONTROL_EXCEPT_NEWLINE_TAB =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal control characters from untrusted text
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

export function sanitizeText(value: unknown): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return stripTerminalSequences(text.replace(/\r\n?/g, "\n"))
    .replace(/\t/g, "  ")
    .replace(CONTROL_EXCEPT_NEWLINE_TAB, "");
}

export function sanitizeLine(value: unknown): string {
  return sanitizeText(value)
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

export function clipLines(
  text: string,
  maxLines: number,
): { lines: string[]; hidden: number } {
  const all = text.split("\n");
  if (all.length <= maxLines) return { lines: all, hidden: 0 };
  return { lines: all.slice(0, maxLines), hidden: all.length - maxLines };
}
