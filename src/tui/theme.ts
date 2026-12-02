import {
  getTerminalColorMode,
  parseColor,
  styleText,
  type TextStyle,
} from "@earendil-works/pi-tui";
import { getTerminalTheme } from "@/cli/helpers/terminal-theme";

const paint = (options: TextStyle) => (text: string) =>
  styleText(text, options, getTerminalColorMode());
const color = (dark: string, light: string) =>
  parseColor(getTerminalTheme() === "light" ? light : dark);
const tint = (dark: string, light: string) => paint({ fg: color(dark, light) });
const accent = tint("#8C8CF9", "#3939BD");
const bold = paint({ bold: true });
const dim = paint({ dim: true });
const backgrounds = {
  selectedBg: color("#33355C", "#DADAF5"),
  userBg: color("#2A2C30", "#ECEDEF"),
  addedBg: color("#213A2B", "#DDF4E1"),
  removedBg: color("#4A221D", "#FBE0DC"),
};
export const theme = {
  accent,
  bold,
  dim,

  accentBold: (s: string) => bold(accent(s)),
  error: tint("#F1689F", "#BA024C"),
  warning: tint("#FEE19C", "#B98813"),
  success: tint("#64CF64", "#28A428"),
  underline: paint({ underline: true }),

  bg: (name: keyof typeof backgrounds, text: string) =>
    paint({ bg: backgrounds[name] })(text),
};
export const selectListTheme = {
  selectedPrefix: accent,
  selectedText: bold,
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
};
export const editorTheme = { borderColor: accent, selectList: selectListTheme };
export const settingsListTheme = {
  label: (s: string, active: boolean) => (active ? accent(s) : s),
  value: accent,
  description: dim,
  cursor: accent("› "),
  hint: dim,
};
export const markdownTheme = {
  heading: bold,
  link: theme.underline,
  linkUrl: dim,
  code: accent,
  codeBlock: (s: string) => s,
  codeBlockBorder: dim,
  quote: dim,
  quoteBorder: dim,
  hr: dim,
  listBullet: accent,
  bold,
  italic: paint({ italic: true }),
  strikethrough: paint({ strikethrough: true }),
  underline: theme.underline,
};
