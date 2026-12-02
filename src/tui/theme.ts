import {
  getTerminalColorMode,
  type MarkdownTheme,
  parseColor,
  type SelectListTheme,
  type SettingsListTheme,
  styleText,
  type TextStyle,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { highlightCode } from "@/cli/helpers/syntax-highlight";
import { getTerminalTheme } from "@/cli/helpers/terminal-theme";

const PALETTE = {
  accent: ["#8C8CF9", "#3939BD"],
  muted: ["#A5A8AB", "#797B7D"],
  faint: ["#6B6E71", "#A5A8AB"],
  success: ["#64CF64", "#28A428"],
  warning: ["#FEE19C", "#B98813"],
  error: ["#F1689F", "#BA024C"],
  userBg: ["#2B2B52", "#E4E4FA"],
  pendingBg: ["#2A2C30", "#ECEDEF"],
  successBg: ["#1E3325", "#E0F3E3"],
  errorBg: ["#43212C", "#FBE2E8"],
} as const;

export type ThemeColor = keyof typeof PALETTE;
export type Paint = (text: string) => string;

const paint = (style: () => TextStyle): Paint => {
  return (text) => text && styleText(text, style(), getTerminalColorMode());
};
const color = (name: ThemeColor) =>
  parseColor(PALETTE[name][getTerminalTheme() === "light" ? 1 : 0]);
const fg = (name: ThemeColor, bold = false) =>
  paint(() => ({ fg: color(name), bold }));

export const theme = {
  fg: (name: ThemeColor, text: string) => fg(name)(text),
  bg: (name: ThemeColor, text: string) =>
    paint(() => ({ bg: color(name) }))(text),
  hex: (hex: string, text: string) =>
    paint(() => ({ fg: parseColor(hex) }))(text),
  bold: paint(() => ({ bold: true })),
  italic: paint(() => ({ italic: true })),
  underline: paint(() => ({ underline: true })),
  strikethrough: paint(() => ({ strikethrough: true })),
  dim: fg("muted"),
  faint: fg("faint"),
  accent: fg("accent"),
  accentBold: fg("accent", true),
  success: fg("success"),
  warning: fg("warning"),
  error: fg("error"),
};

export function selectListTheme(): SelectListTheme {
  return {
    selectedPrefix: theme.accent,
    selectedText: theme.accentBold,
    description: theme.dim,
    scrollInfo: theme.faint,
    noMatch: theme.dim,
  };
}

export function settingsListTheme(): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.accentBold(text) : text),
    value: (text, selected) =>
      selected ? theme.accent(text) : theme.dim(text),
    description: theme.dim,
    cursor: theme.accent("› "),
    hint: theme.faint,
  };
}

function highlight(code: string, lang?: string): string[] {
  const lines = lang ? highlightCode(code, lang) : undefined;
  if (!lines) return code.split("\n");
  return lines.map((spans) =>
    spans.map((span) => theme.hex(span.color, span.text)).join(""),
  );
}

export function markdownTheme(): MarkdownTheme {
  return {
    highlightCode: highlight,
    heading: theme.accentBold,
    link: (text) => theme.underline(theme.accent(text)),
    linkUrl: theme.faint,
    code: theme.success,
    codeBlock: (text) => text,
    codeBlockBorder: theme.faint,
    quote: theme.dim,
    quoteBorder: theme.faint,
    hr: theme.faint,
    listBullet: theme.accent,
    bold: theme.bold,
    italic: theme.italic,
    strikethrough: theme.strikethrough,
    underline: theme.underline,
  };
}

export function rule(label: string, width: number, style: Paint = theme.dim) {
  const room = Math.max(0, width - 4);
  const text = label ? truncateToWidth(` ${label} `, room, "…") : "";
  const fill = Math.max(0, width - 2 - visibleWidth(text));
  return theme.faint("──") + style(text) + theme.faint("─".repeat(fill));
}

export function justify(left: string, right: string, width: number): string {
  const room = width - visibleWidth(right) - 2;
  if (room < 4) return truncateToWidth(left || right, width, "…");
  const fit = truncateToWidth(left, room, "…");
  const gap = width - visibleWidth(fit) - visibleWidth(right);
  return fit + " ".repeat(gap) + right;
}
