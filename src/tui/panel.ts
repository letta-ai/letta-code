import {
  type Component,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { accent, muted } from "./style";
export class Panel implements Component {
  readonly capturesViewportInput = true;
  private offset = 0;
  private page = 1;
  private limit = 0;
  constructor(
    private widget: Component,
    private rows: () => number,
    private preview: string,
  ) {}
  get focused() {
    return "focused" in this.widget && !!this.widget.focused;
  }
  set focused(v: boolean) {
    if ("focused" in this.widget) this.widget.focused = v;
  }
  invalidate() {
    this.widget.invalidate();
  }
  handleInput(data: string) {
    if (
      this.preview &&
      (matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
    ) {
      this.offset = Math.min(
        this.limit,
        Math.max(
          0,
          this.offset + (matchesKey(data, "pageUp") ? -this.page : this.page),
        ),
      );
      return;
    }
    this.widget.handleInput?.(data);
  }
  render(width: number) {
    const inner = Math.max(1, width - 4),
      budget = Math.max(3, this.rows() - 2);
    const controls = this.widget
      .render(inner)
      .slice(0, Math.max(2, budget - (this.preview ? 2 : 0)));
    const content = this.preview
      ? new Text(this.preview, 0, 0).render(inner)
      : [];
    this.page = Math.max(
      0,
      budget - controls.length - (content.length ? 1 : 0),
    );
    this.limit = Math.max(0, content.length - this.page);
    this.offset = Math.min(this.offset, this.limit);
    const lines = [
      ...controls,
      ...content.slice(this.offset, this.offset + this.page),
    ];
    if (content.length && this.page)
      lines.push(
        muted(this.limit ? "PgUp / PgDn · Scroll preview" : "Preview"),
      );
    const edge = accent("─".repeat(Math.max(0, width - 2)));
    return [
      accent("╭") + edge + accent("╮"),
      ...lines.map((line) => {
        const text = truncateToWidth(line, inner);
        return (
          accent("│") +
          " " +
          text +
          " ".repeat(Math.max(0, inner - visibleWidth(text)) + 1) +
          accent("│")
        );
      }),
      accent("╰") + edge + accent("╯"),
    ];
  }
}
