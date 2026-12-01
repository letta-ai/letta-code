import type { Terminal } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";

export class TuiVirtualTerminal implements Terminal {
  private readonly screen: InstanceType<typeof xterm.Terminal>;
  private onInput?: (data: string) => void;
  private onResize?: () => void;
  readonly writes: string[] = [];
  started = false;

  constructor(
    public columns = 80,
    public rows = 24,
  ) {
    this.screen = new xterm.Terminal({
      cols: columns,
      rows,
      allowProposedApi: true,
      scrollback: 1000,
    });
  }

  get kittyProtocolActive(): boolean {
    return true;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
    this.started = true;
  }

  stop(): void {
    this.started = false;
  }

  drainInput(): Promise<void> {
    return Promise.resolve();
  }

  write(data: string): void {
    this.writes.push(data);
    this.screen.write(data);
  }

  moveBy(lines: number): void {
    if (lines > 0) this.write(`\x1b[${lines}B`);
    else if (lines < 0) this.write(`\x1b[${-lines}A`);
  }

  hideCursor(): void {
    this.write("\x1b[?25l");
  }

  showCursor(): void {
    this.write("\x1b[?25h");
  }

  clearLine(): void {
    this.write("\x1b[K");
  }

  clearFromCursor(): void {
    this.write("\x1b[J");
  }

  clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }

  setTitle(): void {}

  setProgress(): void {}

  setProgramStatus(): void {}

  send(data: string): void {
    this.onInput?.(data);
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.screen.resize(columns, rows);
    this.onResize?.();
  }

  flush(): Promise<void> {
    return new Promise((resolve) => this.screen.write("", resolve));
  }

  async viewport(): Promise<string[]> {
    await this.flush();
    const buffer = this.screen.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.rows; row++)
      lines.push(
        buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
      );
    return lines;
  }
}
