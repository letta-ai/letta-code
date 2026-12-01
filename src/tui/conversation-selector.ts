import { fuzzyFilter } from "@earendil-works/pi-tui";
import { stripSystemReminders } from "@/cli/app/system-reminders";
import { formatRelativeTime } from "@/tui/agent-selector";
import { ListDialog, pointer } from "@/tui/list-dialog";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { theme } from "@/tui/theme";
import { isRecord } from "@/utils/type-guards";

type Row = {
  id: string;
  summary?: string;
  lastActive?: string | null;
  preview?: string;
  previewState: "idle" | "loading" | "done";
};

const PAGE = 20;

function messageText(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const content = message.content;
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) =>
              isRecord(part) && typeof part.text === "string" ? part.text : "",
            )
            .join(" ")
        : "";
  const text = sanitizeLine(stripSystemReminders(raw));
  if (!text) return undefined;
  const who = message.message_type === "user_message" ? "you" : "agent";
  return `${who}: ${text}`;
}

type Actions = Pick<
  TuiSession,
  "conversations" | "conversationId" | "select" | "closePicker"
>;

export class ConversationSelector extends ListDialog<Row> {
  private rows: Row[] = [
    { id: "default", summary: undefined, previewState: "idle" },
  ];
  private serverRows?: Row[];
  private cursor: string | null = null;
  private loading = false;
  private loaded = false;
  private error?: string;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly session: Actions,
    private readonly agentId: string,
    private readonly agentName: string | undefined,
    private readonly requestRender: () => void,
  ) {
    super();
    void this.load();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.searchTimer);
  }

  private async fetch(after?: string | null, search?: string): Promise<Row[]> {
    const conversations = await this.session.conversations.listConversations({
      agent_id: this.agentId,
      limit: PAGE,
      order: "desc",
      order_by: "last_run_completion",
      ...(after ? { after } : {}),
      ...(search ? { summary_search: search } : {}),
    });
    return conversations.map((conversation) => ({
      id: conversation.id,
      summary: conversation.summary ?? undefined,
      lastActive:
        conversation.last_message_at ??
        conversation.updated_at ??
        conversation.created_at,
      previewState: "idle" as const,
    }));
  }

  private async load(more = false): Promise<void> {
    if (this.loading || (more && !this.cursor)) return;
    this.loading = true;
    try {
      const page = await this.fetch(more ? this.cursor : null);
      if (this.disposed) return;
      this.cursor = page.length === PAGE ? (page.at(-1)?.id ?? null) : null;
      const known = new Set(this.rows.map((row) => row.id));
      this.rows = [...this.rows, ...page.filter((row) => !known.has(row.id))];
      this.loaded = true;
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
      if (!this.disposed) {
        this.refresh();
        this.requestRender();
      }
    }
  }

  private refresh(): void {
    const query = this.search.getValue();
    const local = query
      ? fuzzyFilter(this.rows, query, (row) => `${row.summary ?? ""} ${row.id}`)
      : this.rows;
    const ids = new Set((this.serverRows ?? []).map((row) => row.id));
    const rows = query
      ? [...(this.serverRows ?? []), ...local.filter((row) => !ids.has(row.id))]
      : local;
    const selected = this.current();
    this.setVisible(rows, (row) =>
      selected
        ? row.id === selected.id
        : row.id === this.session.conversationId,
    );
    this.preview();
  }

  private preview(): void {
    const row = this.current();
    if (!row || row.previewState !== "idle") return;
    row.previewState = "loading";
    const query = {
      limit: 5,
      order: "desc" as const,
      include_return_message_types: [
        "user_message" as const,
        "assistant_message" as const,
      ],
    };
    const request =
      row.id === "default"
        ? this.session.conversations.listAgentMessages(this.agentId, {
            ...query,
            conversation_id: "default",
          })
        : this.session.conversations.listConversationMessages(row.id, {
            ...query,
            agent_id: this.agentId,
          });
    void request
      .then((messages) => {
        row.preview = messages.map(messageText).find(Boolean);
      })
      .catch(() => {})
      .finally(() => {
        row.previewState = "done";
        if (!this.disposed) this.requestRender();
      });
  }

  protected override onQueryChange(query: string): void {
    this.serverRows = undefined;
    this.refresh();
    clearTimeout(this.searchTimer);
    if (!query) return;
    this.searchTimer = setTimeout(() => {
      void this.fetch(null, query)
        .then((rows) => {
          if (this.disposed || this.search.getValue() !== query) return;
          this.serverRows = rows;
          this.refresh();
          this.requestRender();
        })
        .catch(() => {});
    }, 250);
  }

  protected override onSelectionChange(): void {
    this.preview();
    if (!this.search.getValue() && this.selected >= this.visible.length - 2)
      void this.load(true);
  }

  protected choose(row: Row): void {
    this.session.select(row.id);
  }

  protected cancel(): void {
    this.session.closePicker();
  }

  protected title(): string {
    return "Resume a previous conversation";
  }

  protected rowHeight(): number {
    return 2;
  }

  protected rowLines(row: Row, active: boolean): string[] {
    const summary = sanitizeLine(row.summary ?? "");
    const label = summary
      ? summary.length > 40
        ? `${summary.slice(0, 37)}...`
        : summary
      : row.id === "default"
        ? "default"
        : sanitizeLine(row.id);
    const suffix =
      row.id === "default"
        ? theme.faint(" (agent's default conversation)")
        : summary
          ? theme.faint(` (${sanitizeLine(row.id)})`)
          : "";
    const current =
      row.id === this.session.conversationId ? theme.success(" (current)") : "";
    const preview =
      row.previewState === "done"
        ? (row.preview ?? "No in-context messages")
        : row.previewState === "loading"
          ? "Loading preview..."
          : "";
    const active_ = row.lastActive
      ? `Active ${formatRelativeTime(row.lastActive)}`
      : "";
    return [
      pointer(active) +
        (active ? theme.accentBold(label) : label) +
        suffix +
        current,
      theme.dim(`    └ ${[active_, preview].filter(Boolean).join(" · ")}`),
    ];
  }

  protected emptyText(): string {
    if (this.error) return `Error: ${sanitizeLine(this.error)}`;
    if (!this.loaded) return "Loading conversations...";
    return this.search.getValue()
      ? "No matching conversations"
      : `No conversations for ${sanitizeLine(this.agentName ?? this.agentId.slice(0, 12))}`;
  }

  protected hint(): string {
    return `Enter select · ↑↓ navigate · Esc clear/cancel${this.loading ? " (loading…)" : ""}`;
  }
}
