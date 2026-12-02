import {
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
} from "@earendil-works/pi-tui";
import { sessionCommands } from "@/cli/app/terminal-commands";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
export function sessionAutocomplete(session: TuiSession): AutocompleteProvider {
  const provider = new CombinedAutocompleteProvider([], "/", null);
  return {
    applyCompletion: provider.applyCompletion.bind(provider),
    shouldTriggerFileCompletion:
      provider.shouldTriggerFileCompletion.bind(provider),
    async getSuggestions(lines, line, col, options) {
      const before = lines[line]?.slice(0, col) ?? "";
      const prefix = before.match(/(?:^|\s)(@[^\s]*)$/)?.[1];
      if (prefix) {
        const paths = await session
          .searchFiles(prefix.slice(1))
          .catch(() => []);
        const items = paths.map((path) => ({
          label: sanitizeLine(path),
          value: `@${sanitizeLine(path)}`,
        }));
        return options.signal.aborted || !items.length
          ? null
          : { prefix, items };
      }
      if (line !== 0 || !/^\/\S*$/.test(before)) return null;
      const commands = sessionCommands(session.snapshot().device?.raw).map(
        (c) => ({ name: c.cmd.slice(1), description: sanitizeLine(c.desc) }),
      );
      return new CombinedAutocompleteProvider(
        commands,
        "/",
        null,
      ).getSuggestions(lines, line, col, { ...options, force: false });
    },
  };
}
