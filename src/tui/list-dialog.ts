import {
  getKeybindings,
  getSelectPageIndex,
  Input,
  matchesKey,
} from "@earendil-works/pi-tui";
import { DialogFrame, listWindow } from "@/tui/dialog-frame";
import { theme } from "@/tui/theme";

export abstract class ListDialog<T> extends DialogFrame {
  protected readonly search = new Input({
    prompt: theme.dim("Search: "),
    placeholder: "type to filter",
    placeholderStyle: theme.faint,
  });
  protected visible: T[] = [];
  protected selected = 0;
  protected searchable = true;
  private pageSize = 5;

  protected abstract rowHeight(): number;
  protected abstract rowLines(
    item: T,
    active: boolean,
    width: number,
  ): string[];
  protected abstract emptyText(): string;
  protected abstract choose(item: T): void;
  protected abstract cancel(): void;
  protected abstract hint(): string;

  protected onQueryChange(_query: string): void {}

  protected onSelectionChange(): void {}

  protected handleKey(_data: string): boolean {
    return false;
  }

  protected override onFocusChange(focused: boolean): void {
    this.search.focused = focused && this.searchable;
  }

  protected current(): T | undefined {
    return this.visible[this.selected];
  }

  protected setVisible(items: T[], keep?: (item: T) => boolean): void {
    const index = keep ? items.findIndex(keep) : -1;
    this.visible = items;
    this.selected =
      index >= 0
        ? index
        : Math.max(0, Math.min(this.selected, items.length - 1));
  }

  protected move(delta: number): void {
    const count = this.visible.length;
    if (!count) return;
    this.selected = (this.selected + delta + count) % count;
    this.onSelectionChange();
  }

  protected override onWheel(delta: number): void {
    const count = this.visible.length;
    if (!count) return;
    this.selected = Math.max(0, Math.min(count - 1, this.selected + delta));
    this.onSelectionChange();
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (this.handleKey(data)) return;
    if (matchesKey(data, "ctrl+c")) {
      this.cancel();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.searchable && this.search.getValue()) {
        this.search.setValue("");
        this.onQueryChange("");
      } else this.cancel();
      return;
    }
    if (kb.matches(data, "tui.select.up")) {
      this.move(-1);
      return;
    }
    if (kb.matches(data, "tui.select.down")) {
      this.move(1);
      return;
    }
    const page = getSelectPageIndex(
      kb,
      data,
      this.selected,
      this.visible.length,
      this.pageSize,
    );
    if (page !== undefined) {
      this.selected = page;
      this.onSelectionChange();
      return;
    }
    if (kb.matches(data, "tui.select.confirm")) {
      const item = this.current();
      if (item !== undefined) this.choose(item);
      return;
    }
    if (!this.searchable) return;
    const before = this.search.getValue();
    this.search.handleInput(data);
    const after = this.search.getValue();
    if (after !== before) {
      this.selected = 0;
      this.onQueryChange(after);
    }
  }

  protected headerLines(width: number): string[] {
    return this.searchable ? [this.search.render(width)[0] ?? ""] : [];
  }

  protected bodyLines(width: number, room: number): string[] {
    if (!this.visible.length)
      return [theme.dim(`  ${this.emptyText()}`)].slice(0, room);
    const height = Math.max(1, this.rowHeight());
    const more = this.visible.length * height > room ? 1 : 0;
    this.pageSize = Math.max(1, Math.floor((room - more) / height));
    const { start, end } = listWindow(
      this.visible.length,
      this.selected,
      this.pageSize,
    );
    const lines: string[] = [];
    for (let index = start; index < end; index++) {
      const item = this.visible[index] as T;
      const rows = this.rowLines(item, index === this.selected, width);
      for (let line = 0; line < height; line++) lines.push(rows[line] ?? "");
    }
    if (more)
      lines.push(
        theme.faint(`  (${this.selected + 1}/${this.visible.length})`),
      );
    return lines;
  }

  protected footerLines(): string[] {
    return [theme.faint(this.hint())];
  }
}

export function pointer(active: boolean): string {
  return active ? theme.accent("❯ ") : "  ";
}
