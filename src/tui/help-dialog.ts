import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { DialogFrame, listWindow } from "@/tui/dialog-frame";
import { sanitizeLine } from "@/tui/sanitize";
import type { SessionCommand } from "@/tui/session-autocomplete";
import { theme } from "@/tui/theme";
import { getVersion } from "@/version";

export const SHORTCUTS: [string, string][] = [
  ["/", "Open command autocomplete"],
  ["@", "Open file autocomplete"],
  ["Enter", "Send message"],
  ["Shift+Enter", "Insert newline"],
  ["Esc", "Interrupt the current turn / close dialog"],
  ["Ctrl+C", "Clear input / exit (double press)"],
  ["Shift+Tab", "Cycle permission mode"],
  ["Tab", "Autocomplete / cycle reasoning effort on empty input"],
  ["↑ / ↓", "Input history / recall queued message"],
  ["Ctrl+T", "Expand or collapse reasoning"],
  ["Ctrl+R", "Expand or collapse system reminders"],
  ["Ctrl+O", "Expand or collapse tool output"],
  ["PgUp / PgDn", "Scroll the transcript"],
  ["Ctrl+Shift+F", "Search the transcript"],
  ["Ctrl+Home / Ctrl+End", "Jump to top / latest message"],
];

export class HelpDialog extends DialogFrame {
  private tab: "commands" | "shortcuts" = "commands";
  private selected = 0;

  constructor(
    private readonly commands: readonly SessionCommand[],
    private readonly onClose: () => void,
  ) {
    super();
  }

  private rows(): [string, string][] {
    return this.tab === "commands"
      ? this.commands.map((command) => [
          sanitizeLine(command.cmd),
          sanitizeLine(command.desc),
        ])
      : SHORTCUTS;
  }

  private move(delta: number): void {
    const count = this.rows().length;
    this.selected = Math.max(0, Math.min(count - 1, this.selected + delta));
  }

  protected override onWheel(delta: number): void {
    this.move(delta);
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))
      this.onClose();
    else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.tab = this.tab === "commands" ? "shortcuts" : "commands";
      this.selected = 0;
    } else if (kb.matches(data, "tui.select.up")) this.move(-1);
    else if (kb.matches(data, "tui.select.down")) this.move(1);
    else if (kb.matches(data, "tui.select.pageUp")) this.move(-8);
    else if (kb.matches(data, "tui.select.pageDown")) this.move(8);
  }

  protected title(): string {
    return `Letta Code v${getVersion()}`;
  }

  protected headerLines(): string[] {
    const tab = (id: typeof this.tab, label: string) =>
      id === this.tab
        ? theme.bg("selectedBg", theme.bold(` ${label} `))
        : theme.dim(` ${label} `);
    return [
      `${tab("commands", `Commands (${this.commands.length})`)} ${tab("shortcuts", `Shortcuts (${SHORTCUTS.length})`)}`,
    ];
  }

  protected bodyLines(_width: number, room: number): string[] {
    const rows = this.rows();
    const pad = Math.min(
      22,
      rows.reduce((max, [name]) => Math.max(max, name.length), 0),
    );
    const { start, end } = listWindow(rows.length, this.selected, room);
    return rows.slice(start, end).map(([name, description], offset) => {
      const active = start + offset === this.selected;
      const label = name.padEnd(pad);
      return `${active ? theme.accent("› ") : "  "}${active ? theme.accentBold(label) : label}  ${theme.dim(description)}`;
    });
  }

  protected footerLines(): string[] {
    return [theme.faint("↑↓ scroll · Tab switch · Esc close")];
  }
}
