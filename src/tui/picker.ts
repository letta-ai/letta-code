import {
  type Component,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  Input,
  matchesKey,
  type SelectItem,
  SelectList,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { rule, selectListTheme, theme } from "@/tui/theme";

export type PickerOptions = {
  title: () => string;
  hint?: string;
  filter?: boolean;
  text?: (value: string) => boolean;
  digits?: boolean;
  mask?: boolean;
  body?: () => string[];
  onSelect: (item: SelectItem, text: string) => void;
  onCancel: () => void;
};

export type Dialog = Component & {
  setMaxRows?(rows: number): void;
  dispose?(): void;
};

const LIST_KEYS = ["up", "down", "pageUp", "pageDown", "confirm"] as const;

export function pickerItem(
  value: string,
  label: unknown,
  about?: unknown,
): SelectItem {
  return {
    value,
    label: sanitizeText(label).replace(/\n/g, " "),
    description: sanitizeLine(about ?? ""),
  };
}
const MAX_LIST_ROWS = 10;

export class Picker implements Dialog, Focusable {
  focused = false;
  readonly input: Input;
  private items: SelectItem[] = [];
  private visible: SelectItem[] = [];
  private list = new SelectList([], 1, selectListTheme());
  private listRows = MAX_LIST_ROWS;
  private maxRows = 14;

  constructor(
    private readonly options: PickerOptions,
    items: SelectItem[] = [],
  ) {
    this.input = new Input({
      prompt: theme.dim(options.filter ? "Search: " : "  ↳ "),
      placeholder: options.filter ? "type to filter" : "type here",
      placeholderStyle: theme.faint,
    });
    this.setItems(items);
  }

  get capturesViewportInput(): boolean {
    return this.options.filter === true;
  }

  get selected(): SelectItem | undefined {
    return this.list.getSelectedItem() ?? undefined;
  }

  get query(): string {
    return this.input.getValue().trim();
  }

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(3, rows);
  }

  setItems(items: SelectItem[], selected = this.selected?.value): void {
    this.items = items;
    const text = (item: SelectItem) =>
      `${item.label} ${item.description ?? ""}`;
    const query = this.options.filter ? this.query : "";
    this.visible = query ? fuzzyFilter(items, query, text) : items;
    this.list = new SelectList(this.visible, this.listRows, selectListTheme());
    const index = this.visible.findIndex((item) => item.value === selected);
    if (index > 0) this.list.setSelectedIndex(index);
    this.list.onSelect = (item) => this.options.onSelect(item, this.query);
  }

  private typing(): boolean {
    const value = this.selected?.value;
    const freeText = value !== undefined && this.options.text?.(value);
    return this.options.filter || freeText === true;
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    const { options } = this;
    if (kb.matches(data, "tui.select.cancel")) {
      const clear = matchesKey(data, "escape") && !options.filter && this.query;
      if (clear) this.input.setValue("");
      else options.onCancel();
    } else if (LIST_KEYS.some((key) => kb.matches(data, `tui.select.${key}`))) {
      if (this.visible.length) this.list.handleInput(data);
    } else if (this.typing()) {
      const before = this.query;
      this.input.handleInput(data);
      if (options.filter && this.query !== before) this.setItems(this.items);
    } else if (options.digits && /^[1-9]$/.test(data)) {
      const item = this.visible[Number(data) - 1];
      if (!item) return;
      this.list.setSelectedIndex(Number(data) - 1);
      if (!options.text?.(item.value)) options.onSelect(item, "");
    }
  }

  invalidate(): void {
    this.list.invalidate();
  }

  render(rawWidth: number): string[] {
    const width = Math.max(1, rawWidth);
    const { options } = this;
    const typing = this.typing();
    const filter = options.filter ? " · type to filter" : "";
    const count = this.visible.length;
    const room = Math.max(1, this.maxRows - (typing ? 3 : 2));
    const cap = Math.min(room, MAX_LIST_ROWS);
    const listRows = Math.max(1, count <= cap ? count : cap - 1);
    if (listRows !== this.listRows) {
      this.listRows = listRows;
      this.setItems(this.items);
    }
    const list = count
      ? this.list.render(width)
      : [theme.dim("  Nothing to show")];
    const bodyRoom = Math.max(0, room - list.length);
    const body = (options.body?.() ?? []).flatMap((line) =>
      wrapTextWithAnsi(line, width),
    );
    const hidden = body.length - bodyRoom + 1;
    if (body.length > bodyRoom)
      body.splice(bodyRoom - 1, hidden, theme.faint(`… +${hidden} lines`));
    this.input.focused = this.focused && typing;
    const masked = `${theme.dim("  ↳ ")}${"•".repeat(Math.min(this.input.getValue().length, Math.max(0, width - 4)))}`;
    const line = options.mask ? masked : (this.input.render(width)[0] ?? "");
    const field = typing ? [line] : [];
    return [
      rule(options.title(), width, theme.accentBold),
      ...body.slice(0, bodyRoom),
      ...(options.filter ? [...field, ...list] : [...list, ...field]),
      rule(options.hint ?? `enter select${filter} · esc cancel`, width),
    ].map((line) => truncateToWidth(line, width, "…"));
  }
}
