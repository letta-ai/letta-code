import { stripTerminalSequences } from "@earendil-works/pi-tui";

const CONTROL_EXCEPT_NEWLINE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal control characters from untrusted text
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

export function sanitizeText(value: unknown): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return stripTerminalSequences(text.replace(/\r\n?/g, "\n"))
    .replace(/\t/g, "  ")
    .replace(CONTROL_EXCEPT_NEWLINE, "");
}

export function sanitizeLine(value: unknown): string {
  return sanitizeText(value)
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

const ESC = String.fromCharCode(27);
const SGR = new RegExp(`(${ESC}\\[[0-9;:]*m)`, "g");

export function sanitizeStatusline(line: string): string {
  const parts = line.split(SGR);
  if (parts.length === 1) return sanitizeText(line).replaceAll("\n", " ");
  const safe = parts
    .map((part, index) =>
      index % 2 ? part : sanitizeText(part).replaceAll("\n", " "),
    )
    .join("");
  return `${safe}${ESC}[0m`;
}
