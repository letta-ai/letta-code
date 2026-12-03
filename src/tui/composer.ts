import { KeybindingsManager } from "@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { CustomEditor } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/custom-editor.js";
import { getEditorTheme } from "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  getKeybindings,
  type SlashCommand,
  setKeybindings,
  type TUI,
} from "@earendil-works/pi-tui";
import { sanitizeLine } from "@/tui/sanitize";

const FILE_TOKEN = /(?:^|\s)@((?:(?!\s@)[^\n])*)$/;

class SessionAutocomplete extends CombinedAutocompleteProvider {
  constructor(
    commands: SlashCommand[],
    private readonly searchFiles: (query: string) => Promise<string[]>,
  ) {
    super(commands, process.cwd(), null);
  }

  override async getSuggestions(
    lines: string[],
    line: number,
    col: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const query = FILE_TOKEN.exec((lines[line] ?? "").slice(0, col))?.[1];
    if (query === undefined) {
      const before = (lines[line] ?? "").slice(0, col);
      return /^\/\S*$/.test(before) && line === 0
        ? super.getSuggestions(lines, line, col, options)
        : null;
    }
    const paths = await this.searchFiles(query).catch(() => []);
    if (options.signal.aborted || !paths.length) return null;
    const items = paths.map(sanitizeLine).map((path) => ({
      value: `@${path}`,
      label: path.split("/").at(-1) || path,
      description: path,
    }));
    return { prefix: `@${query}`, items };
  }
}

export class ComposerEditor extends CustomEditor {
  onSubmitText?: (text: string) => void;
  private readonly commands: SlashCommand[] = [];

  constructor(tui: TUI, searchFiles: (query: string) => Promise<string[]>) {
    const bindings = new KeybindingsManager();
    setKeybindings(bindings);
    super(tui, getEditorTheme(), bindings, {
      paddingX: 1,
      embedWorkingStatus: true,
    });
    this.disableSubmit = true;
    this.setAutocompleteProvider(
      new SessionAutocomplete(this.commands, searchFiles),
    );
  }

  setCommands(commands: readonly { cmd: string; desc: string }[]): void {
    const next = commands.map(({ cmd, desc }) => ({
      name: cmd.replace(/^\//, ""),
      description: sanitizeLine(desc),
    }));
    this.commands.splice(0, this.commands.length, ...next);
  }

  override handleInput(data: string): void {
    const submit =
      !data.includes("\x1b[200~") &&
      getKeybindings().matches(data, "tui.input.submit");
    const { line, col } = this.getCursor();
    if (!submit) super.handleInput(data);
    else if (col > 0 && this.getLines()[line]?.[col - 1] === "\\") {
      this.disableSubmit = false;
      super.handleInput(data);
      this.disableSubmit = true;
    } else if (
      !this.isShowingAutocomplete() ||
      this.confirmAutocomplete() !== "applied"
    )
      this.onSubmitText?.(this.getExpandedText());
  }
}
