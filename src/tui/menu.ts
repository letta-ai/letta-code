import {
  Container,
  fuzzyFilter,
  Input,
  matchesKey,
  type SelectItem,
  SelectList,
  Text,
} from "@earendil-works/pi-tui";

const plain = (value: string) => value;
const accent = (value: string) => "\x1b[36m" + value + "\x1b[39m";
export const selectTheme = {
  selectedPrefix: accent,
  selectedText: accent,
  description: plain,
  scrollInfo: plain,
  noMatch: plain,
};

export class Menu extends Container {
  readonly capturesViewportInput = true;
  private readonly search = new Input({ placeholder: "Filter…" });
  private rows = 0;
  onQuery?: (query: string) => void;
  override render(width: number) {
    if (this.rows !== this.terminalRows()) this.rebuild();
    return super.render(width);
  }
  private list!: SelectList;
  constructor(
    private title: string,
    private items: SelectItem[],
    private choose: (value: string) => void,
    private cancel: () => void,
    private terminalRows: () => number,
    private searchable = true,
  ) {
    super();
    this.rebuild();
  }
  setItems(items: SelectItem[]) {
    this.items = items;
    this.rebuild();
  }
  set focused(value: boolean) {
    this.search.focused = value;
  }
  get focused() {
    return this.search.focused;
  }
  private rebuild() {
    this.rows = this.terminalRows();
    this.clear();
    this.addChild(new Text(this.title, 0, 0));
    if (this.searchable) this.addChild(this.search);
    const filtered = fuzzyFilter(this.items, this.search.getValue(), (item) =>
      [item.label, item.description, item.value].join(" "),
    );
    this.list = new SelectList(
      filtered,
      Math.max(1, Math.min(8, Math.floor(this.rows / 2) - 3)),
      selectTheme,
    );
    this.list.onSelect = (item) => this.choose(item.value);
    this.addChild(
      filtered.length
        ? this.list
        : new Text(this.search.getValue() ? "No matches" : "No entries", 0, 0),
    );
  }
  handleInput(data: string) {
    if (matchesKey(data, "escape")) return this.cancel();
    if (
      !this.searchable ||
      (["up", "down", "enter", "pageUp", "pageDown"] as const).some((key) =>
        matchesKey(data, key),
      )
    )
      return this.list.handleInput(data);
    const before = this.search.getValue();
    this.search.handleInput(data);
    if (before !== this.search.getValue()) {
      this.rebuild();
      this.onQuery?.(this.search.getValue());
    }
  }
}
