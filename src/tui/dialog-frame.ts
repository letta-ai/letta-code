import {
  type Component,
  type Focusable,
  getKeybindings,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "@/tui/theme";

export interface DockDialog extends Component {
  setMaxRows(rows: number): void;
  dispose?(): void;
}

export function titleRule(title: string, width: number): string {
  const label = title ? ` ${title} ` : "";
  const clipped = truncateToWidth(label, Math.max(0, width - 4), "…");
  const left = theme.border("──");
  const fill = Math.max(0, width - 2 - visibleWidth(clipped));
  return left + theme.accentBold(clipped) + theme.border("─".repeat(fill));
}

export function fitLine(line: string, width: number): string {
  return visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line;
}

export function listWindow(
  count: number,
  selected: number,
  room: number,
): { start: number; end: number } {
  if (room <= 0) return { start: 0, end: 0 };
  if (count <= room) return { start: 0, end: count };
  const start = Math.max(
    0,
    Math.min(selected - Math.floor(room / 2), count - room),
  );
  return { start, end: start + room };
}

export abstract class DialogFrame implements DockDialog, Focusable {
  readonly capturesViewportInput = true;
  protected maxRows = 12;
  protected scrollTop = 0;
  private bodyOverflow = 0;
  private isFocused = false;

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.onFocusChange(value);
  }

  protected onFocusChange(_focused: boolean): void {}

  protected abstract title(): string;
  protected abstract headerLines(width: number): string[];
  protected abstract bodyLines(width: number, room: number): string[];
  protected abstract footerLines(width: number): string[];

  setMaxRows(rows: number): void {
    this.maxRows = Math.max(1, rows);
  }

  invalidate(): void {}

  protected scrollWindow(lines: readonly string[], room: number): string[] {
    const maxTop = Math.max(0, lines.length - room);
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxTop));
    this.bodyOverflow = maxTop;
    return lines.slice(this.scrollTop, this.scrollTop + room);
  }

  protected reveal(line: number, room: number): void {
    if (line < this.scrollTop) this.scrollTop = line;
    else if (line >= this.scrollTop + room) this.scrollTop = line - room + 1;
  }

  protected get overflow(): number {
    return this.bodyOverflow;
  }

  protected scrollBy(lines: number): void {
    this.scrollTop = Math.max(
      0,
      Math.min(this.scrollTop + lines, this.bodyOverflow),
    );
  }

  protected handleScrollKey(data: string): boolean {
    const kb = getKeybindings();
    const page = Math.max(1, this.maxRows - 4);
    if (kb.matches(data, "tui.select.pageUp")) this.scrollBy(-page);
    else if (kb.matches(data, "tui.select.pageDown")) this.scrollBy(page);
    else return false;
    return true;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel") return { handled: true, render: false };
    this.onWheel(event.wheelDelta ?? 0);
    return { handled: true, render: true };
  }

  protected onWheel(delta: number): void {
    this.scrollBy(delta);
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    this.bodyOverflow = 0;
    const footerRows = Math.min(
      this.maxRows,
      this.footerLines(safeWidth).length,
    );
    const headRoom = Math.max(0, this.maxRows - footerRows);
    const head = [
      titleRule(this.title(), safeWidth),
      ...this.headerLines(safeWidth),
    ].slice(0, headRoom);
    const room = Math.max(0, this.maxRows - footerRows - head.length);
    const body = room > 0 ? this.bodyLines(safeWidth, room).slice(0, room) : [];
    const footer = this.footerLines(safeWidth).slice(-footerRows);
    return [...head, ...body, ...footer].map((line) =>
      fitLine(line, safeWidth),
    );
  }
}
