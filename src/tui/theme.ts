import { DynamicBorder } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/dynamic-border.js";
import {
  getMarkdownTheme as markdownTheme,
  type ThemeColor as PiColor,
  theme as piTheme,
  getSelectListTheme as selectListTheme,
  setThemeInstance,
  getSettingsListTheme as settingsListTheme,
  Theme,
} from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { THEME_TOKENS } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-tokens.js";
export { markdownTheme, selectListTheme, settingsListTheme };

import {
  getTerminalColorMode,
  parseColor,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

import { getTerminalTheme } from "@/cli/helpers/terminal-theme";

export const PALETTE = {
  accent: ["#8C8CF9", "#3939BD"],
  syntaxIndigo: ["#7272E5", "#5252C2"],
  muted: ["#A5A8AB", "#52565B"],
  faint: ["#6B6E71", "#63666B"],
  success: ["#64CF64", "#15692D"],
  warning: ["#FEE19C", "#875900"],
  error: ["#F1689F", "#BA024C"],
  userBg: ["#2B2B52", "#E4E4FA"],
  pendingBg: ["#2A2C30", "#ECEDEF"],
  successBg: ["#1E3325", "#E0F3E3"],
  errorBg: ["#43212C", "#FBE2E8"],
} as const;

function installPalette() {
  const light = getTerminalTheme() === "light";
  const at = light ? 1 : 0;
  const colors: Record<string, string> = {
    accent: PALETTE.accent[at],
    borderAccent: PALETTE.accent[at],
    border: "#7272E5",
    borderMuted: PALETTE.faint[at],
    muted: PALETTE.muted[at],
    dim: PALETTE.faint[at],
    error: PALETTE.error[at],
    warning: PALETTE.warning[at],
    success: PALETTE.success[at],
    selectedBg: PALETTE.userBg[at],
    userMessageBg: PALETTE.userBg[at],
    toolOutput: PALETTE.muted[at],
    toolErrorBg: PALETTE.errorBg[at],
    toolSuccessBg: PALETTE.successBg[at],
    toolPendingBg: PALETTE.pendingBg[at],
    toolDiffAdded: PALETTE.success[at],
    toolDiffRemoved: PALETTE.error[at],
    thinkingText: PALETTE.muted[at],
    mdHeading: PALETTE.accent[at],
    mdLink: PALETTE.accent[at],
    syntaxKeyword: PALETTE.accent[at],
    syntaxComment: PALETTE.faint[at],
    syntaxFunction: PALETTE.syntaxIndigo[at],
    syntaxType: light ? PALETTE.syntaxIndigo[at] : "",
    syntaxString: PALETTE.success[at],
    syntaxNumber: PALETTE.warning[at],
  };
  const values = Object.fromEntries(
    Object.keys(THEME_TOKENS).map((key) => [key, colors[key] ?? ""]),
  ) as Record<keyof typeof THEME_TOKENS, string>;
  setThemeInstance(
    new Theme(values, values, getTerminalColorMode(), {
      name: "Letta",
      appearance: light ? "light" : "dark",
    }),
  );
}
installPalette();

export type ThemeColor = "muted" | "faint" | "accent" | "success" | "error";
export type Paint = (text: string) => string;
const fg =
  (color: PiColor): Paint =>
  (text) =>
    piTheme.fg(color, text);
export const theme = {
  fg: (name: ThemeColor, text: string) =>
    piTheme.fg(name === "faint" ? "dim" : name, text),
  hex: (hex: string, text: string) =>
    piTheme.style(text, { bg: parseColor(hex) }),
  color: (text: string, hex: string, bold: boolean) =>
    piTheme.style(text, { fg: parseColor(hex), bold }),
  bold: (text: string) => piTheme.bold(text),
  dim: fg("muted"),
  faint: fg("dim"),
  accent: fg("accent"),
  accentBold: (text: string) => piTheme.bold(piTheme.fg("accent", text)),
  success: fg("success"),
  warning: fg("warning"),
  error: fg("error"),
};
export function rule(label: string, width: number, style: Paint = theme.dim) {
  const room = Math.max(0, width - 4);
  const text = label ? truncateToWidth(` ${label} `, room, "…") : "";
  const fill = Math.max(0, width - 2 - visibleWidth(text));
  return (
    theme.faint("──") +
    style(text) +
    (new DynamicBorder(theme.faint).render(fill)[0] ?? "")
  );
}
