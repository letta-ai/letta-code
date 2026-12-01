import { type Component, Container } from "@earendil-works/pi-tui";
import type { FileDiff } from "@/tui/diff-view";
import {
  AssistantBody,
  ReasoningBody,
  renderCommand,
  renderError,
  renderStatus,
  renderUser,
} from "@/tui/message-rows";
import type { TranscriptItem } from "@/tui/presenter";
import { renderSubagentGroup } from "@/tui/subagent-rows";
import { renderToolRow } from "@/tui/tool-row";

export type ViewPrefs = {
  reasoningExpanded: boolean;
  remindersExpanded: boolean;
  toolsExpanded: boolean;
};

export type TranscriptContext = {
  prefs: ViewPrefs;
  serverDiffs(toolCallId: string): FileDiff[] | undefined;
};

class ItemRow implements Component {
  private cache?: { width: number; lines: string[] };
  private assistant?: AssistantBody;
  private reasoning?: ReasoningBody;

  constructor(
    private item: TranscriptItem,
    private readonly context: TranscriptContext,
  ) {
    this.bind();
  }

  get kind(): TranscriptItem["kind"] {
    return this.item.kind;
  }

  private bind(): void {
    if (this.item.kind === "assistant") {
      this.assistant ??= new AssistantBody();
      this.assistant.setText(this.item.text);
    } else if (this.item.kind === "reasoning") {
      this.reasoning ??= new ReasoningBody();
      this.reasoning.setText(this.item.text);
    }
  }

  update(item: TranscriptItem): void {
    if (item === this.item) return;
    this.item = item;
    this.cache = undefined;
    this.bind();
  }

  invalidate(): void {
    this.cache = undefined;
    this.assistant?.invalidate();
    this.reasoning?.invalidate();
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const lines = this.build(Math.max(1, width));
    this.cache = { width, lines };
    return lines;
  }

  private build(width: number): string[] {
    const { item } = this;
    const { prefs } = this.context;
    switch (item.kind) {
      case "status":
        return renderStatus(item.lines, width);
      case "error":
        return renderError(item.text, width);
      case "command":
        return renderCommand(item.input, item.output, width);
      case "user":
        return renderUser(item.text, width, prefs.remindersExpanded);
      case "assistant":
        return this.assistant?.render(width) ?? [];
      case "reasoning":
        return (
          this.reasoning?.render(width, {
            live: item.live,
            expanded: prefs.reasoningExpanded,
            durationMs: item.durationMs,
          }) ?? []
        );
      case "tool":
        return [
          "",
          ...renderToolRow(item, width, {
            expanded: prefs.toolsExpanded,
            serverDiffs: this.context.serverDiffs(item.row.toolCallId),
          }),
        ];
      case "subagent_group":
        return renderSubagentGroup(item.group, width);
    }
  }
}

function sameItem(a: TranscriptItem, b: TranscriptItem): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "user":
      return a.text === (b as typeof a).text;
    case "assistant":
      return a.text === (b as typeof a).text && a.live === (b as typeof a).live;
    case "reasoning": {
      const other = b as typeof a;
      return (
        a.text === other.text &&
        a.live === other.live &&
        a.durationMs === other.durationMs
      );
    }
    case "tool": {
      const other = b as typeof a;
      return (
        a.row === other.row &&
        a.input === other.input &&
        a.approval === other.approval &&
        a.live === other.live &&
        a.todos === other.todos
      );
    }
    case "status":
      return a.lines.join("\n") === (b as typeof a).lines.join("\n");
    case "error":
      return a.text === (b as typeof a).text;
    case "command": {
      const other = b as typeof a;
      return a.input === other.input && a.output === other.output;
    }
    case "subagent_group":
      return a.group === (b as typeof a).group;
  }
}

export class TranscriptView extends Container {
  private rows = new Map<string, { row: ItemRow; item: TranscriptItem }>();
  private order: ItemRow[] = [];

  constructor(
    private readonly header: Component,
    private readonly context: TranscriptContext,
    private readonly footer: Component,
  ) {
    super();
    this.children = [header, footer];
  }

  setItems(items: readonly TranscriptItem[]): void {
    const next = new Map<string, { row: ItemRow; item: TranscriptItem }>();
    const order: ItemRow[] = [];
    for (const item of items) {
      if (next.has(item.key)) continue;
      const previous = this.rows.get(item.key);
      let row = previous?.row;
      if (!row || row.kind !== item.kind) row = new ItemRow(item, this.context);
      else if (previous && !sameItem(previous.item, item)) row.update(item);
      next.set(item.key, { row, item });
      order.push(row);
    }
    this.rows = next;
    this.order = order;
    this.children = [this.header, ...order, this.footer];
  }

  reset(): void {
    this.rows.clear();
    this.order = [];
    this.children = [this.header, this.footer];
  }

  refresh(): void {
    for (const row of this.order) row.invalidate();
    this.header.invalidate();
    this.footer.invalidate();
  }
}
