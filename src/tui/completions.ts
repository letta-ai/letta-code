import type {
  AutocompleteItem,
  AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { TerminalSession } from "@/cli/app/terminal-session";

export function sessionAutocomplete(
  store: TerminalSession,
): AutocompleteProvider {
  return {
    triggerCharacters: ["/", "@"],
    async getSuggestions(lines, line, col, { signal }) {
      const before = lines[line]?.slice(0, col) ?? "";
      const prefix =
        before.match(/(?:^|\s)(@[^\s]*)$/)?.[1] ??
        (line === 0 ? before.match(/^\/[^\s]*$/)?.[0] : undefined);
      if (!prefix) return null;
      let items: AutocompleteItem[];
      if (prefix.startsWith("/")) {
        items = sessionCommands(store.snapshot().device?.raw)
          .filter((c) => c.cmd.startsWith(prefix) && c.cmd !== prefix)
          .map((c) => ({ value: c.cmd, label: c.cmd, description: c.desc }));
      } else {
        const paths = await store.searchFiles(prefix.slice(1)).catch(() => []);
        items = paths.map((path) => ({ value: "@" + path, label: path }));
      }
      return signal.aborted || !items.length ? null : { prefix, items };
    },
    applyCompletion(lines, line, col, item, prefix) {
      const current = lines[line] ?? "";
      const start = col - prefix.length;
      const completed = [...lines];
      completed[line] =
        current.slice(0, start) + item.value + " " + current.slice(col);
      return {
        lines: completed,
        cursorLine: line,
        cursorCol: start + item.value.length + 1,
      };
    },
  };
}
