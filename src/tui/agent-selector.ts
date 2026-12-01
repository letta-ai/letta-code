import { fuzzyFilter, Input, matchesKey } from "@earendil-works/pi-tui";
import { isLocalAgentId } from "@/agent/agent-id";
import { ListDialog, pointer } from "@/tui/list-dialog";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { inputPlaceholder, theme } from "@/tui/theme";
import type { PickerAgent } from "@/types/agent-picker";

type Tab = "pinned" | "cloud" | "shared" | "local" | "new";

const TAB_LABELS: Record<Tab, string> = {
  pinned: "Pinned",
  cloud: "Cloud",
  shared: "Shared",
  local: "Local",
  new: "New",
};

const EMPTY: Record<Tab, string> = {
  pinned: "No pinned or favorite agents, use /pin to save",
  cloud: "No agents found",
  shared: "No shared agents found",
  local: "No local agents found",
  new: "",
};

type TabData = {
  agents: PickerAgent[];
  cursor: string | null;
  loading: boolean;
  loaded: boolean;
  error?: string;
  query: string;
};

export function formatRelativeTime(
  value: string | null | undefined,
  now = Date.now(),
): string {
  if (!value) return "Never";
  const then = Date.parse(value);
  if (Number.isNaN(then)) return "Never";
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "Just now";
  const unit = (count: number, name: string) =>
    `${count} ${name}${count === 1 ? "" : "s"} ago`;
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 7) return unit(days, "day");
  return unit(Math.floor(days / 7), "week");
}

type Actions = Pick<
  TuiSession,
  | "listAgents"
  | "listAgentCollection"
  | "createPickerAgent"
  | "deletePickerAgent"
  | "unpinPickerAgent"
  | "select"
  | "closePicker"
>;

export class AgentSelector extends ListDialog<PickerAgent> {
  private tab: Tab = "pinned";
  private readonly tabs: Tab[];
  private readonly data = new Map<Tab, TabData>();
  private readonly name = new Input({
    prompt: theme.dim("Agent name: "),
    placeholder: inputPlaceholder("Letta Code"),
    placeholderStyle: theme.faint,
  });
  private confirmDelete?: { agent: PickerAgent; input: Input; busy: boolean };
  private notice?: string;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly session: Actions,
    private readonly currentAgentId: string,
    private readonly requestRender: () => void,
  ) {
    super();
    const cloud = !isLocalAgentId(currentAgentId);
    this.tabs = cloud
      ? ["pinned", "cloud", "shared", "local", "new"]
      : ["pinned", "local", "new"];
    this.name.onSubmit = (value) => {
      this.notice = "Creating agent…";
      void this.session.createPickerAgent(
        value.trim() || "Letta Code",
        cloud ? "api" : "local",
      );
    };
    void this.load("pinned");
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.searchTimer);
  }

  private tabData(tab: Tab): TabData {
    let data = this.data.get(tab);
    if (!data) {
      data = {
        agents: [],
        cursor: null,
        loading: false,
        loaded: false,
        query: "",
      };
      this.data.set(tab, data);
    }
    return data;
  }

  private async load(tab: Tab, more = false): Promise<void> {
    if (tab === "new") return;
    const data = this.tabData(tab);
    if (data.loading || (more && !data.cursor)) return;
    data.loading = true;
    data.error = undefined;
    const query = data.query || undefined;
    try {
      const page =
        tab === "cloud"
          ? await this.session.listAgents(more ? data.cursor : null, query)
          : await this.session.listAgentCollection(
              tab,
              more ? data.cursor : null,
              query,
            );
      if (this.disposed || data.query !== (query ?? "")) return;
      data.agents = more ? [...data.agents, ...page.agents] : page.agents;
      data.cursor = page.nextCursor;
      data.loaded = true;
    } catch (error) {
      data.error = error instanceof Error ? error.message : String(error);
    } finally {
      data.loading = false;
      if (!this.disposed) {
        if (tab === this.tab) this.refresh();
        this.requestRender();
      }
    }
  }

  private refresh(): void {
    const data = this.tabData(this.tab);
    const query = this.search.getValue();
    const serverSearch = this.tab === "cloud" || this.tab === "shared";
    const agents =
      query && !serverSearch
        ? fuzzyFilter(
            data.agents,
            query,
            (agent) => `${agent.name ?? ""} ${agent.id}`,
          )
        : data.agents;
    const selected = this.current();
    this.setVisible(agents, (agent) =>
      selected ? agent.id === selected.id : agent.id === this.currentAgentId,
    );
  }

  private switchTab(delta: number): void {
    const index = this.tabs.indexOf(this.tab);
    this.tab = this.tabs[
      (index + delta + this.tabs.length) % this.tabs.length
    ] as Tab;
    this.notice = undefined;
    this.searchable = this.tab !== "new";
    this.search.focused = this.focused && this.searchable;
    this.name.focused = this.focused && this.tab === "new";
    this.search.setValue(this.tabData(this.tab).query);
    this.selected = 0;
    if (this.tab !== "new" && !this.tabData(this.tab).loaded)
      void this.load(this.tab);
    this.refresh();
  }

  protected override onFocusChange(focused: boolean): void {
    this.search.focused = focused && this.searchable && !this.confirmDelete;
    this.name.focused = focused && this.tab === "new";
    if (this.confirmDelete) this.confirmDelete.input.focused = focused;
  }

  protected override onQueryChange(query: string): void {
    if (this.tab !== "cloud" && this.tab !== "shared") {
      this.refresh();
      return;
    }
    const tab = this.tab;
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      const data = this.tabData(tab);
      data.query = query;
      data.cursor = null;
      data.loading = false;
      void this.load(tab);
    }, 250);
  }

  protected override onSelectionChange(): void {
    if (this.selected >= this.visible.length - 2)
      void this.load(this.tab, true);
  }

  private handleDelete(data: string): void {
    const pending = this.confirmDelete;
    if (!pending || pending.busy) return;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.confirmDelete = undefined;
      this.search.focused = this.focused;
      return;
    }
    pending.input.handleInput(data);
  }

  private startDelete(agent: PickerAgent): void {
    const expected = agent.name || agent.id.slice(0, 12);
    const input = new Input({
      prompt: theme.dim("> "),
      placeholder: inputPlaceholder("(type the agent's name)"),
      placeholderStyle: theme.faint,
    });
    input.focused = this.focused;
    const pending = { agent, input, busy: false };
    input.onSubmit = (value) => {
      if (value !== expected || pending.busy) return;
      pending.busy = true;
      void this.session
        .deletePickerAgent(agent.id)
        .then(() => {
          for (const data of this.data.values()) data.loaded = false;
          this.notice = `Deleted ${sanitizeLine(expected)}`;
        })
        .catch((error) => {
          this.notice = error instanceof Error ? error.message : String(error);
        })
        .finally(() => {
          this.confirmDelete = undefined;
          this.search.focused = this.focused;
          void this.load(this.tab);
          this.requestRender();
        });
    };
    this.confirmDelete = pending;
    this.search.focused = false;
  }

  protected override handleKey(data: string): boolean {
    if (this.confirmDelete) {
      this.handleDelete(data);
      return true;
    }
    if (matchesKey(data, "tab")) {
      this.switchTab(1);
      return true;
    }
    if (matchesKey(data, "shift+tab")) {
      this.switchTab(-1);
      return true;
    }
    if (this.tab === "new") {
      if (matchesKey(data, "escape") && this.name.getValue())
        this.name.setValue("");
      else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))
        this.cancel();
      else this.name.handleInput(data);
      return true;
    }
    const agent = this.current();
    if (matchesKey(data, "ctrl+d") && agent && this.tab !== "shared") {
      this.startDelete(agent);
      return true;
    }
    if (matchesKey(data, "ctrl+p") && agent && this.tab === "pinned") {
      void this.session
        .unpinPickerAgent(agent.id)
        .then(() => this.load("pinned"))
        .catch((error) => {
          this.notice = error instanceof Error ? error.message : String(error);
          this.requestRender();
        });
      return true;
    }
    return false;
  }

  protected choose(agent: PickerAgent): void {
    this.session.select(agent.id);
  }

  protected cancel(): void {
    this.session.closePicker();
  }

  protected title(): string {
    return "Swap to a different agent";
  }

  protected override headerLines(width: number): string[] {
    const tabs = this.tabs
      .map((tab) =>
        tab === this.tab
          ? theme.bg("selectedBg", theme.bold(` ${TAB_LABELS[tab]} `))
          : theme.dim(` ${TAB_LABELS[tab]} `),
      )
      .join(" ");
    if (this.confirmDelete) {
      const { agent, input, busy } = this.confirmDelete;
      return [
        `Delete ${theme.bold(sanitizeLine(agent.name || agent.id))}? ${theme.error("This action can not be undone.")}`,
        busy ? theme.dim("Deleting…") : (input.render(width)[0] ?? ""),
      ];
    }
    if (this.tab === "new") return [tabs, this.name.render(width)[0] ?? ""];
    return [tabs, ...super.headerLines(width)];
  }

  protected rowHeight(): number {
    return 2;
  }

  protected rowLines(agent: PickerAgent, active: boolean): string[] {
    const name = sanitizeLine(agent.name || "Unnamed");
    const current = agent.id === this.currentAgentId;
    const model =
      typeof agent.model === "string" ? sanitizeLine(agent.model) : "";
    const meta = [
      formatRelativeTime(agent.last_run_completion),
      model,
      agent.creator?.name
        ? `Shared by ${sanitizeLine(agent.creator.name)}`
        : "",
      sanitizeLine(agent.description ?? ""),
    ].filter(Boolean);
    return [
      pointer(active) +
        (active ? theme.accentBold(name) : name) +
        theme.faint(` · ${sanitizeLine(agent.id)}`) +
        (current ? theme.success(" (current)") : ""),
      theme.dim(`    ${meta.join(" · ")}`),
    ];
  }

  protected override bodyLines(width: number, room: number): string[] {
    if (this.confirmDelete) return [];
    if (this.tab === "new")
      return [
        theme.dim(
          "  Enter a name for your new agent, or press Enter for the default.",
        ),
        ...(this.notice ? [theme.dim(`  ${sanitizeLine(this.notice)}`)] : []),
      ].slice(0, room);
    return super.bodyLines(width, room);
  }

  protected emptyText(): string {
    const data = this.tabData(this.tab);
    if (data.error) return `Error: ${sanitizeLine(data.error)}`;
    if (data.loading || !data.loaded) return "Loading agents...";
    return EMPTY[this.tab];
  }

  protected hint(): string {
    if (this.confirmDelete) return "Enter to delete · Esc cancel";
    if (this.tab === "new") return "Enter create · Tab switch · Esc cancel";
    const notice = this.notice ? `${sanitizeLine(this.notice)} · ` : "";
    const loading = this.tabData(this.tab).loading ? " (loading…)" : "";
    return `${notice}Enter select · ↑↓ navigate · Tab switch${this.tab === "shared" ? "" : " · Ctrl+D delete"}${this.tab === "pinned" ? " · Ctrl+P unpin" : ""} · Esc cancel${loading}`;
  }
}
