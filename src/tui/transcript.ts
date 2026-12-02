import {
  type Component,
  Container,
  type DefaultTextStyle,
  Markdown,
  Spacer,
  Text,
} from "@earendil-works/pi-tui";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { toolInput } from "@/cli/app/terminal-view-model";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { markdownTheme, theme } from "@/tui/theme";
import { panel, toolPanel } from "@/tui/tools";

export type ViewPrefs = Record<"reasoning" | "reminders" | "tools", boolean>;
type Entry = [key: string, deps: unknown[], make: () => Component];
type Session = Pick<TuiSession, "rowLifecycle" | "approvedArguments">;

const markdown = (text: string, style?: DefaultTextStyle) =>
  new Markdown(sanitizeText(text), 1, 0, markdownTheme(), style);
const note = (text: string) => new Text(text, 1, 0);

function reasoning(text: string, live: boolean, ms = 0, open = false) {
  const took = ms ? ` for ${Math.max(1, Math.round(ms / 1000))}s` : "";
  const state = live ? "Thinking…" : `Thought${took}`;
  const label = `${state} (ctrl+t to ${open ? "collapse" : "expand"})`;
  const style = { color: theme.dim, italic: true };
  return open
    ? markdown(`${label}\n\n${text}`, style)
    : note(theme.italic(theme.dim(label)));
}

function* entries(
  state: Snapshot,
  prefs: ViewPrefs,
  session: Session,
): Generator<Entry> {
  if (state.status === "connecting" && !state.rows.length) return;
  const { finished, durations } = session.rowLifecycle;
  const waiting = new Set(state.approvals.map((a) => a.context?.toolCallId));
  const queued = new Set(state.queue.map((item) => item.clientMessageId));
  function* notices(index: number): Generator<Entry> {
    for (const notice of state.notices) {
      if (Math.min(state.committed, notice.index) !== index) continue;
      const command = notice.input ? `${sanitizeLine(notice.input)}\n` : "";
      const text = theme.accent(command) + theme.dim(sanitizeText(notice.text));
      yield [`notice:${notice.id}`, [notice], () => note(text)];
    }
  }
  const rowEntry = (row: TranscriptRow, index: number): Entry | undefined => {
    const live = !finished.has(row.key);
    if (row.kind === "tool_call") {
      const approved = session.approvedArguments.get(row.toolCallId);
      const pending = waiting.has(row.toolCallId) && !row.result;
      const input = toolInput(row, session.approvedArguments);
      const view = { row, ...input, live, expanded: prefs.tools, pending };
      const deps: unknown[] = [row.status, row.result, row.rawArguments];
      deps.push(row.toolInput, approved, live, pending);
      return [row.key, deps, () => toolPanel(view)];
    }
    const { text, key } = row;
    if (row.kind === "user") {
      if (index >= state.committed && row.otid && queued.has(row.otid)) return;
      const shown = prefs.reminders ? text : stripSystemReminders(text);
      const body = sanitizeText(shown);
      return [key, [text], () => (body ? panel([body], "userBg") : note(""))];
    }
    if (row.kind === "assistant") return [key, [text], () => markdown(text)];
    if (row.kind !== "reasoning")
      return [key, [text], () => note(theme.dim(sanitizeText(text)))];
    const ms = durations.get(key);
    const make = () => reasoning(text, live, ms, prefs.reasoning);
    return [key, [text, live, ms], make];
  };
  yield* notices(0);
  for (const [index, row] of state.rows.entries()) {
    const entry = rowEntry(row, index);
    if (entry) yield entry;
    yield* notices(index + 1);
  }
  const { commandOutput: output, error } = state;
  if (output)
    yield ["output", [output], () => note(theme.dim(sanitizeText(output)))];
  const failure = theme.warning(`⚠ ${sanitizeText(error)}`);
  if (error) yield ["error", [error], () => note(failure)];
}

export class Transcript extends Container {
  private cache = new Map<string, { deps: unknown[]; view: Component[] }>();

  constructor(
    private readonly header: Component,
    private readonly footer: Component,
    private readonly prefs: ViewPrefs,
    private readonly session: Session,
  ) {
    super();
    this.children = [header, footer];
  }

  reset(): void {
    this.cache.clear();
  }

  sync(state: Snapshot): void {
    const next: typeof this.cache = new Map();
    for (const [key, deps, make] of entries(state, this.prefs, this.session)) {
      const hit = this.cache.get(key);
      const fresh =
        hit?.deps.length === deps.length &&
        hit.deps.every((dep, index) => dep === deps[index]);
      const view = fresh && hit ? hit.view : [new Spacer(1), make()];
      if (!next.has(key)) next.set(key, { deps, view });
    }
    this.cache = next;
    const rows = [...next.values()].flatMap((entry) => entry.view);
    this.children = [this.header, ...rows, this.footer];
  }
}
