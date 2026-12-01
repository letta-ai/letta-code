import {
  type Color,
  type EditorTheme,
  getTerminalColorMode,
  type MarkdownTheme,
  parseColor,
  type SelectListTheme,
  type SettingsListTheme,
  styleText,
  type TextStyle,
} from "@earendil-works/pi-tui";
import { getTerminalTheme } from "@/cli/helpers/terminal-theme";

type Palette = {
  accent: string;
  accentLight: string;
  text: string;
  muted: string;
  disabled: string;
  success: string;
  warning: string;
  error: string;
  addedBg: string;
  removedBg: string;
  userBg: string;
  selectedBg: string;
};

const DARK: Palette = {
  accent: "#8C8CF9",
  accentLight: "#BEBEEE",
  text: "#DEE1E4",
  muted: "#A5A8AB",
  disabled: "#6B6E71",
  success: "#64CF64",
  warning: "#FEE19C",
  error: "#F1689F",
  addedBg: "#213A2B",
  removedBg: "#4A221D",
  userBg: "#2A2C30",
  selectedBg: "#33355C",
};

const LIGHT: Palette = {
  accent: "#3939BD",
  accentLight: "#6F6FD0",
  text: "#202020",
  muted: "#797B7D",
  disabled: "#A5A8AB",
  success: "#28A428",
  warning: "#B98813",
  error: "#BA024C",
  addedBg: "#DDF4E1",
  removedBg: "#FBE0DC",
  userBg: "#ECEDEF",
  selectedBg: "#DADAF5",
};

export type ThemeColor = keyof Palette;

const parsed = new Map<string, Color>();

function color(hex: string): Color {
  let value = parsed.get(hex);
  if (!value) {
    value = parseColor(hex);
    parsed.set(hex, value);
  }
  return value;
}

function palette(): Palette {
  return getTerminalTheme() === "light" ? LIGHT : DARK;
}

function style(text: string, options: TextStyle): string {
  return text ? styleText(text, options, getTerminalColorMode()) : text;
}

export const theme = {
  fg(name: ThemeColor, text: string): string {
    return style(text, { fg: color(palette()[name]) });
  },
  bg(name: ThemeColor, text: string): string {
    return style(text, { bg: color(palette()[name]) });
  },
  hex(hex: string, text: string): string {
    return style(text, { fg: color(hex) });
  },
  bold(text: string): string {
    return style(text, { bold: true });
  },
  dim(text: string): string {
    return style(text, { fg: color(palette().muted) });
  },
  faint(text: string): string {
    return style(text, { fg: color(palette().disabled) });
  },
  italic(text: string): string {
    return style(text, { italic: true });
  },
  underline(text: string): string {
    return style(text, { underline: true });
  },
  inverse(text: string): string {
    return style(text, { inverse: true });
  },
  strikethrough(text: string): string {
    return style(text, { strikethrough: true });
  },
  accent(text: string): string {
    return style(text, { fg: color(palette().accent) });
  },
  accentBold(text: string): string {
    return style(text, { fg: color(palette().accent), bold: true });
  },
  success(text: string): string {
    return style(text, { fg: color(palette().success) });
  },
  warning(text: string): string {
    return style(text, { fg: color(palette().warning) });
  },
  error(text: string): string {
    return style(text, { fg: color(palette().error) });
  },
  border(text: string): string {
    return style(text, { fg: color(palette().disabled) });
  },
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

export function editorTheme(): EditorTheme {
  return { borderColor: theme.border, selectList: selectListTheme() };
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

export function markdownTheme(
  highlightCode?: MarkdownTheme["highlightCode"],
): MarkdownTheme {
  return {
    heading: theme.accentBold,
    link: (text) => theme.underline(theme.fg("accentLight", text)),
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
    highlightCode,
  };
}

/**
 * pi-tui's `Input` draws its block cursor on top of the first placeholder
 * character. A leading space gives the cursor its own cell so the hint text
 * stays fully legible while the field is empty.
 */
export function inputPlaceholder(text: string): string {
  return ` ${text}`;
}
