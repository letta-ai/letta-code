import * as pi from "@earendil-works/pi-tui";
import { sanitizeLine } from "@/tui/sanitize";
import { selectListTheme, theme } from "@/tui/theme";

export type Choice = {
  label: string;
  description?: string;
  choose(): void;
  input?: pi.Input;
};
export class Picker {
  readonly capturesViewportInput = true;
  focused = false;
  protected search = new pi.Input({
    prompt: "Search: ",
    placeholder: " type to filter",
    placeholderStyle: theme.dim,
  });
  private list!: pi.SelectList;
  private choices: Choice[] = [];
  private room = 8;
  detail?: (width: number) => string[];
  private offset = 0;
  private back?: () => void;
  page(title: string, choices: Choice[], detail?: Picker["detail"]) {
    const previous = this.choices,
      heading = this.title,
      query = this.search.getValue();
    this.back = () => {
      this.back = undefined;
      this.detail = undefined;
      this.title = heading;
      this.search.setValue(query);
      this.replace(previous);
    };
    this.title = title;
    this.detail = detail;
    this.offset = 0;
    this.search.setValue("");
    this.replace(
      choices.length ? choices : [{ label: "Back", choose: this.back }],
    );
  }
  constructor(
    public title: string,
    private close: () => void,
    private searchable = true,
  ) {
    this.replace([]);
  }
  replace(choices = this.choices) {
    this.choices = choices;
    const selected = this.list?.getSelectedItem()?.label;
    const items = this.choices.map((row, i) => ({
      label: sanitizeLine(row.label),
      description: sanitizeLine(row.description),
      value: String(i),
    }));
    const rows = pi.fuzzyFilter(
      items,
      this.search.getValue(),
      (row) => `${row.label} ${row.description}`,
    );
    this.list = new pi.SelectList(
      rows,
      Math.max(1, this.room - 3),
      selectListTheme,
    );
    const index = rows.findIndex((row) => row.label === selected);
    if (index > 0) this.list.setSelectedIndex(index);
    this.list.onSelect = (item) => this.choices[Number(item.value)]?.choose();
    this.list.onCancel = this.close;
  }
  setMaxRows(rows: number) {
    if (this.room !== rows) {
      this.room = rows;
      this.replace();
    }
  }
  invalidate() {
    this.list.invalidate();
  }
  private current() {
    const row = this.list.getSelectedItem();
    return row ? this.choices[Number(row.value)] : undefined;
  }
  handleInput(data: string) {
    const key = pi.parseKey(data);
    if (key === "escape" || key === "ctrl+c")
      return (this.back ?? this.close)();
    if (this.detail && (key === "pageUp" || key === "pageDown")) {
      this.offset = Math.max(0, this.offset + (key === "pageUp" ? -1 : 1));
      return;
    }
    if (["enter", "up", "down", "pageUp", "pageDown"].includes(key ?? ""))
      return this.list.handleInput(data);
    const field = this.current()?.input;
    if (field) return field.handleInput(data);
    if (this.searchable) {
      this.search.handleInput(data);
      this.replace();
    } else if (/^[1-9]$/.test(data)) {
      const i = Number(data) - 1;
      this.list.setSelectedIndex(i);
      if (!this.choices[i]?.input) this.choices[i]?.choose();
    }
  }
  render(width: number) {
    const title = pi.truncateToWidth(`─ ${sanitizeLine(this.title)} `, width);
    const head = theme.accent(
      title + "─".repeat(Math.max(0, width - pi.visibleWidth(title))),
    );
    this.search.focused = this.focused;
    const controls = [
      ...(this.searchable ? this.search.render(width) : []),
      ...this.list.render(width),
    ];
    const field = this.current()?.input;
    if (field?.getValue()) controls.push(...field.render(width));
    const n = Math.max(0, this.room - controls.length - 2);
    const details = this.detail?.(width) ?? [];
    this.offset = Math.min(this.offset, Math.max(0, details.length - n));
    return [
      head,
      ...details.slice(this.offset, this.offset + n),
      ...controls.slice(0, this.room - 2),
      theme.dim("─".repeat(width)),
    ];
  }
}
