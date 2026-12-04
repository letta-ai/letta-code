import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js";
import { ThemedText } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/themed-text.js";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/user-message.js";
import {
  type Component,
  Container,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import type { TranscriptRow } from "@letta-ai/letta-agent-sdk";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { toolInput } from "@/cli/app/terminal-view-model";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { markdownTheme, theme } from "@/tui/theme";
import { toolPanel } from "@/tui/tools";

export type ViewPrefs = Record<"reasoning" | "reminders" | "tools", boolean>;
type Entry = [key: string, deps: unknown[], make: () => Component];
type Session = Pick<TuiSession, "rowLifecycle" | "approvedArguments">;

function assistant(
  text: string,
  thinking = false,
  hidden = false,
  label?: string,
) {
  const message = {
    content: thinking
      ? [{ type: "thinking", thinking: sanitizeText(text) }]
      : [{ type: "text", text: sanitizeText(text) }],
    stopReason: "stop",
  };
  // The renderer reads content and stopReason. Session-level metadata lives on the snapshot.
  return new AssistantMessageComponent(
    message as AssistantMessage,
    hidden,
    markdownTheme(),
    label,
  );
}
const note = (text: string) => new Text(text, 1, 0);

function chatNotice(build: () => string): Container {
  const block = new Container();
  block.addChild(new Spacer(1));
  block.addChild(new ThemedText(build, 1, 0));
  return block;
}

function isStatus(notice: Snapshot["notices"][number] | undefined): boolean {
  return !!notice && !notice.input && !notice.group && !notice.level;
}

function reasoning(text: string, live: boolean, ms = 0, open = false) {
  const took = ms ? ` for ${Math.max(1, Math.round(ms / 1000))}s` : "";
  const state = live ? "Thinking…" : `Thought${took}`;
  const label = `${state} (ctrl+t to ${open ? "collapse" : "expand"})`;
  return assistant(text, true, !open, label);
}

function* entries(
  state: Snapshot,
  prefs: ViewPrefs,
  session: Session,
  tui: TUI,
  previewsByCall: ReadonlyMap<string, readonly unknown[]>,
): Generator<Entry> {
  if (
    state.status === "connecting" &&
    !state.rows.length &&
    !state.notices.length &&
    !state.error
  )
    return;
  const { finished, durations } = session.rowLifecycle;
  const waiting = new Map(
    state.approvals.map((a) => [a.context?.toolCallId, a.context?.diffs]),
  );
  const queued = new Set(state.queue.map((item) => item.clientMessageId));
  const byIndex = new Map<number, Snapshot["notices"][number][]>();
  for (const notice of state.notices) {
    const index = Math.min(state.committed, notice.index);
    const atIndex = byIndex.get(index);
    if (atIndex) atIndex.push(notice);
    else byIndex.set(index, [notice]);
  }
  function* notices(index: number): Generator<Entry> {
    const atIndex = byIndex.get(index);
    if (!atIndex) return;
    for (const [position, notice] of atIndex.entries()) {
      if (isStatus(notice) && isStatus(atIndex[position + 1])) continue;
      const text = sanitizeText(notice.text);
      const make = () => {
        if (notice.level === "warning")
          return chatNotice(() => theme.warning(`Warning: ${text}`));
        if (notice.input || notice.group) {
          const command = notice.input ? `${sanitizeLine(notice.input)}\n` : "";
          return note(theme.accent(command) + theme.dim(text));
        }
        return chatNotice(() => theme.faint(text));
      };
      yield [`notice:${notice.id}`, [notice], make];
    }
  }
  const rowEntry = (row: TranscriptRow, index: number): Entry | undefined => {
    const live = !finished.has(row.key);
    if (row.kind === "tool_call") {
      const approved = session.approvedArguments.get(row.toolCallId);
      const pending = waiting.has(row.toolCallId) && !row.result;
      const input = toolInput(row, session.approvedArguments);
      const previews = previewsByCall.get(row.toolCallId);
      const view = {
        row,
        ...input,
        expanded: prefs.tools,
        pending,
        previews,
      };
      const deps: unknown[] = [row.status, row.result, row.rawArguments];
      deps.push(row.toolInput, approved, pending, previews);
      return [row.key, deps, () => toolPanel(view, tui)];
    }
    const { text, key } = row;
    if (row.kind === "user") {
      if (index >= state.committed && row.otid && queued.has(row.otid)) return;
      const shown = prefs.reminders ? text : stripSystemReminders(text);
      const body = sanitizeText(shown);
      return [
        key,
        [text],
        () =>
          body ? new UserMessageComponent(body, markdownTheme()) : note(""),
      ];
    }
    if (row.kind === "assistant") return [key, [text], () => assistant(text)];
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
  if (error)
    yield [
      "error",
      [error],
      () => {
        let message = error;
        try {
          const data = JSON.parse(error);
          const detail =
            data?.error?.message ??
            data?.message ??
            data?.detail ??
            data?.error;
          if (typeof detail === "string") message = detail;
        } catch {
          /* Plain-text errors are already displayable. */
        }
        return chatNotice(() => theme.error(`Error: ${sanitizeText(message)}`));
      },
    ];
}

export class Transcript extends Container {
  private previews = new Map<string, readonly unknown[]>();
  private lifecycle?: Session["rowLifecycle"];
  private cache = new Map<string, { deps: unknown[]; view: Component }>();

  constructor(
    private readonly header: Component,
    private readonly footer: Component,
    private readonly prefs: ViewPrefs,
    private readonly session: Session,
    private readonly tui: TUI,
  ) {
    super();
    this.children = [header, footer];
  }

  reset(): void {
    this.cache.clear();
  }

  sync(state: Snapshot): void {
    if (this.lifecycle !== this.session.rowLifecycle) {
      this.lifecycle = this.session.rowLifecycle;
      this.previews.clear();
    }
    for (const { context } of state.approvals) {
      if (context?.toolCallId && context.diffs?.length)
        this.previews.set(context.toolCallId, context.diffs);
    }
    const next: typeof this.cache = new Map();
    const rows: Component[] = [];
    for (const [key, deps, make] of entries(
      state,
      this.prefs,
      this.session,
      this.tui,
      this.previews,
    )) {
      const hit = this.cache.get(key);
      const fresh =
        hit?.deps.length === deps.length &&
        hit.deps.every((dep, index) => dep === deps[index]);
      if (next.has(key)) continue;
      const view = fresh && hit ? hit.view : make();
      if (rows.length && view instanceof UserMessageComponent)
        rows.push(new Spacer(1));
      rows.push(view);
      next.set(key, { deps, view });
    }
    this.cache = next;
    this.children = [this.header, ...rows, this.footer];
  }
}
