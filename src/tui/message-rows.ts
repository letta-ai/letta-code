import {
  Markdown,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import { CLI_GLYPHS } from "@/cli/helpers/glyphs";
import { highlightCode } from "@/cli/helpers/syntax-highlight";
import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { spansToAnsi } from "@/tui/diff-view";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { markdownTheme, theme } from "@/tui/theme";
import { getVersion } from "@/version";

const LOGO = [
  "  DFFFFF  ",
  "DF      DF",
  "DF  DF  DF",
  "DF      DF",
  "  DFFFFF  ",
];

function highlight(code: string, lang?: string): string[] {
  const spans = lang ? highlightCode(code, lang) : undefined;
  return spans ? spans.map(spansToAnsi) : code.split("\n");
}

export function createMarkdown(text: string, paddingX: number): Markdown {
  return new Markdown(text, paddingX, 0, markdownTheme(highlight));
}

function trimBlock(lines: readonly string[]): string[] {
  const out = lines.map((line) => line.trimEnd());
  while (out.length && !visibleWidth(out[out.length - 1] ?? "")) out.pop();
  while (out.length && !visibleWidth(out[0] ?? "")) out.shift();
  return out;
}

function gutter(lines: string[], mark: string): string[] {
  return lines.map((line, index) =>
    index === 0 && line.startsWith("  ") ? `${mark} ${line.slice(2)}` : line,
  );
}

function accentMarkup(text: string, base: (value: string) => string): string {
  return text
    .split(/(\*\*[^*]+\*\*)/)
    .map((part) =>
      part.startsWith("**") && part.endsWith("**")
        ? theme.accent(part.slice(2, -2))
        : base(part),
    )
    .join("");
}

export type WelcomeInfo = {
  model?: string;
  connection: string;
  location?: string;
  connecting: boolean;
  notices: string[];
};

export function renderWelcome(info: WelcomeInfo, width: number): string[] {
  const detail = [
    `${theme.bold("Letta Code")} ${theme.dim(`v${getVersion()}`)}`,
    theme.dim(
      info.model
        ? `${sanitizeLine(info.model)} · ${info.connection}`
        : info.connection,
    ),
    theme.dim(
      info.connecting
        ? "Connecting to app server…"
        : sanitizeLine(info.location ?? ""),
    ),
  ];
  const lines = [""];
  if (width < 40) lines.push(...detail);
  else
    for (const [index, row] of LOGO.entries()) {
      const art = [...row]
        .map((cell) =>
          cell === "F"
            ? theme.bg("accent", " ")
            : cell === "D"
              ? theme.bg("selectedBg", " ")
              : " ",
        )
        .join("");
      lines.push(` ${art}  ${detail[index - 1] ?? ""}`.trimEnd());
    }
  for (const notice of info.notices)
    lines.push("", theme.warning(`  ${sanitizeLine(notice)}`));
  return lines;
}

export function renderStatus(
  lines: readonly string[],
  width: number,
): string[] {
  const room = Math.max(8, width - 2);
  return [
    "",
    ...lines.flatMap((line, index) =>
      wrapTextWithAnsi(accentMarkup(sanitizeText(line), theme.dim), room).map(
        (wrapped, part) =>
          (index === 0 && part === 0
            ? `${theme.dim(CLI_GLYPHS.bullet)} `
            : "  ") + wrapped,
      ),
    ),
  ];
}

export function renderError(text: string, width: number): string[] {
  const room = Math.max(8, width - 2);
  return [
    "",
    ...wrapTextWithAnsi(theme.warning(sanitizeText(text)), room).map(
      (line, index) => (index === 0 ? `${theme.warning("⚠")} ` : "  ") + line,
    ),
  ];
}

export function renderCommand(
  input: string,
  output: string,
  width: number,
): string[] {
  const room = Math.max(8, width - 5);
  return [
    "",
    `${theme.success(CLI_GLYPHS.bullet)} ${sanitizeLine(input)}`,
    ...wrapTextWithAnsi(theme.dim(sanitizeText(output)), room).map(
      (line, index) =>
        (index === 0 ? theme.faint(`  ${CLI_GLYPHS.result}  `) : "     ") +
        line,
    ),
  ];
}

export function splitReminders(text: string): {
  body: string;
  reminders: string[];
} {
  const reminders: string[] = [];
  let rest = text;
  for (;;) {
    const start = rest.indexOf(SYSTEM_REMINDER_OPEN);
    if (start < 0) break;
    const end = rest.indexOf(SYSTEM_REMINDER_CLOSE, start);
    if (end < 0) break;
    reminders.push(rest.slice(start + SYSTEM_REMINDER_OPEN.length, end).trim());
    rest =
      rest.slice(0, start) + rest.slice(end + SYSTEM_REMINDER_CLOSE.length);
  }
  return { body: stripSystemReminders(text), reminders };
}

export function renderUser(
  text: string,
  width: number,
  remindersExpanded: boolean,
): string[] {
  const { body, reminders } = splitReminders(text);
  const room = Math.max(8, width - 3);
  const out: string[] = [];
  if (body) {
    out.push("");
    const wrapped = sanitizeText(body)
      .split("\n")
      .flatMap((line) => {
        const parts = wrapTextWithAnsi(line, room);
        return parts.length ? parts : [""];
      });
    for (const [index, line] of wrapped.entries()) {
      const row = `${index === 0 ? theme.accent(CLI_GLYPHS.prompt) : " "} ${line}`;
      out.push(
        theme.bg(
          "userBg",
          row + " ".repeat(Math.max(0, width - visibleWidth(row))),
        ),
      );
    }
  }
  if (!reminders.length) return out;
  if (!out.length) out.push("");
  const count = reminders.reduce(
    (total, reminder) => total + reminder.split("\n").length,
    0,
  );
  const label =
    reminders.length === 1
      ? "System reminder"
      : `${reminders.length} system reminders`;
  if (!remindersExpanded) {
    out.push(
      theme.faint(
        `  ▸ ${label} · ${count} line${count === 1 ? "" : "s"} (ctrl+r to expand)`,
      ),
    );
    return out;
  }
  out.push(theme.faint(`  ▾ ${label} (ctrl+r to collapse)`));
  for (const reminder of reminders)
    out.push(
      ...wrapTextWithAnsi(theme.faint(sanitizeText(reminder)), room).map(
        (line) => `    ${line}`,
      ),
    );
  return out;
}

export class AssistantBody {
  private readonly markdown = createMarkdown("", 2);
  private text = "";

  setText(text: string): boolean {
    if (text === this.text) return false;
    this.text = text;
    this.markdown.setText(sanitizeText(text));
    return true;
  }

  render(width: number): string[] {
    const lines = trimBlock(this.markdown.render(width));
    if (!lines.length) return [];
    return ["", ...gutter(lines, theme.accent(CLI_GLYPHS.bullet))];
  }

  invalidate(): void {
    this.markdown.invalidate();
  }
}

export function formatThinkingDuration(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

const LIVE_REASONING_ROWS = 16;

export class ReasoningBody {
  private readonly markdown = new Markdown("", 2, 0, markdownTheme(highlight), {
    color: theme.dim,
    italic: true,
  });
  private text = "";

  setText(text: string): boolean {
    if (text === this.text) return false;
    this.text = text;
    this.markdown.setText(sanitizeText(text));
    return true;
  }

  render(
    width: number,
    state: { live: boolean; expanded: boolean; durationMs?: number },
  ): string[] {
    const glyph = state.expanded ? "▾" : state.live ? "✻" : "▸";
    const label = state.live
      ? "Thinking…"
      : state.durationMs !== undefined
        ? `Thought for ${formatThinkingDuration(state.durationMs)}`
        : "Thought";
    const head = theme.dim(
      `${glyph} ${label} (ctrl+t to ${state.expanded ? "collapse" : "expand"})`,
    );
    if (!state.expanded) return ["", head];
    const body = trimBlock(this.markdown.render(width));
    const shown =
      state.live && body.length > LIVE_REASONING_ROWS
        ? body.slice(-LIVE_REASONING_ROWS)
        : body;
    return ["", head, ...(shown.length ? ["", ...shown] : [])];
  }

  invalidate(): void {
    this.markdown.invalidate();
  }
}
