import {
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  CombinedAutocompleteProvider,
  fuzzyFilter,
} from "@earendil-works/pi-tui";
import { sanitizeLine } from "@/tui/sanitize";

export type SessionCommand = { cmd: string; desc: string };

const FILE_TOKEN = /(?:^|\s)@([^\s]*)$/;
const COMMAND_TOKEN = /^\/[^\s]*$/;

export class SessionAutocompleteProvider implements AutocompleteProvider {
  private readonly applier = new CombinedAutocompleteProvider([], "/", null);

  constructor(
    private readonly commands: () => readonly SessionCommand[],
    private readonly searchFiles: (query: string) => Promise<string[]>,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
    const file = FILE_TOKEN.exec(before);
    if (file) {
      const query = file[1] ?? "";
      let paths: string[] = [];
      try {
        paths = await this.searchFiles(query);
      } catch {
        return null;
      }
      if (options.signal.aborted || !paths.length) return null;
      return {
        prefix: `@${query}`,
        items: paths.map((path) => {
          const clean = sanitizeLine(path);
          return {
            value: `@${clean}`,
            label: clean.split("/").at(-1) || clean,
            description: clean,
          };
        }),
      };
    }
    if (cursorLine !== 0 || !COMMAND_TOKEN.test(before)) return null;
    const query = before.slice(1);
    const all = this.commands().map((command) => ({
      value: command.cmd.replace(/^\//, ""),
      label: command.cmd,
      description: sanitizeLine(command.desc),
    }));
    const items = query ? fuzzyFilter(all, query, (item) => item.value) : all;
    return items.length ? { prefix: before, items } : null;
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ) {
    return this.applier.applyCompletion(
      lines,
      cursorLine,
      cursorCol,
      item,
      prefix,
    );
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    return FILE_TOKEN.test((lines[cursorLine] ?? "").slice(0, cursorCol));
  }
}
