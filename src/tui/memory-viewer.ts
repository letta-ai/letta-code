import {
  getKeybindings,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { DialogFrame, listWindow } from "@/tui/dialog-frame";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { theme } from "@/tui/theme";
import type { MemoryFileEntry } from "@/types/protocol_v2";

export type MemoryNode = {
  label: string;
  prefix: string;
  entry?: MemoryFileEntry;
};

type Branch = { children: Map<string, Branch>; entry?: MemoryFileEntry };

export function buildMemoryTree(
  entries: readonly MemoryFileEntry[],
): MemoryNode[] {
  const root: Branch = { children: new Map() };
  for (const entry of entries) {
    let node = root;
    for (const part of entry.relative_path.split("/").filter(Boolean)) {
      let child = node.children.get(part);
      if (!child) {
        child = { children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
    node.entry = entry;
  }
  const out: MemoryNode[] = [];
  const walk = (branch: Branch, ancestors: boolean[]) => {
    const names = [...branch.children.keys()].sort((a, b) =>
      a.localeCompare(b),
    );
    for (const [index, name] of names.entries()) {
      const child = branch.children.get(name) as Branch;
      const last = index === names.length - 1;
      const prefix =
        ancestors.map((done) => (done ? "    " : "│   ")).join("") +
        (last ? "└── " : "├── ");
      const directory = child.children.size > 0 && !child.entry;
      out.push({
        label: sanitizeLine(name) + (directory ? "/" : ""),
        prefix,
        entry: child.entry,
      });
      walk(child, [...ancestors, last]);
    }
  };
  walk(root, []);
  return out;
}

const SPLIT_MIN_WIDTH = 80;

export class MemoryViewer extends DialogFrame {
  private readonly nodes: MemoryNode[];
  private readonly files: number[];
  private cursor = 0;
  private open = false;

  constructor(
    entries: readonly MemoryFileEntry[],
    private readonly onClose: () => void,
  ) {
    super();
    this.nodes = buildMemoryTree(entries);
    this.files = this.nodes.flatMap((node, index) =>
      node.entry ? [index] : [],
    );
  }

  private selectedEntry(): MemoryFileEntry | undefined {
    const index = this.files[this.cursor];
    return index === undefined ? undefined : this.nodes[index]?.entry;
  }

  private content(entry: MemoryFileEntry, width: number): string[] {
    if (entry.kind === "image") return [theme.dim("(image)")];
    const text = sanitizeText(entry.content);
    if (!text.trim()) return [theme.dim("(empty)")];
    return text.split("\n").flatMap((line) => {
      const wrapped = wrapTextWithAnsi(line, Math.max(8, width));
      return wrapped.length ? wrapped : [""];
    });
  }

  private move(delta: number): void {
    if (!this.files.length) return;
    this.cursor = Math.max(
      0,
      Math.min(this.files.length - 1, this.cursor + delta),
    );
  }

  protected override onWheel(delta: number): void {
    if (this.open) this.scrollBy(delta);
    else this.move(delta);
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, "ctrl+c")) {
      this.onClose();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.open) {
        this.open = false;
        this.scrollTop = 0;
      } else this.onClose();
      return;
    }
    if (this.open) {
      if (this.handleScrollKey(data)) return;
      if (kb.matches(data, "tui.select.up")) this.scrollBy(-1);
      else if (kb.matches(data, "tui.select.down")) this.scrollBy(1);
      return;
    }
    if (kb.matches(data, "tui.select.up")) this.move(-1);
    else if (kb.matches(data, "tui.select.down")) this.move(1);
    else if (kb.matches(data, "tui.select.pageUp")) this.move(-8);
    else if (kb.matches(data, "tui.select.pageDown")) this.move(8);
    else if (kb.matches(data, "tui.select.confirm") && this.selectedEntry()) {
      this.open = true;
      this.scrollTop = 0;
    }
  }

  protected title(): string {
    const entry = this.selectedEntry();
    return this.open && entry
      ? sanitizeLine(entry.relative_path)
      : "View your agent's memory";
  }

  protected headerLines(): string[] {
    return [];
  }

  private treeLines(width: number, room: number): string[] {
    const selected = this.files[this.cursor] ?? 0;
    const { start, end } = listWindow(this.nodes.length, selected, room);
    return this.nodes.slice(start, end).map((node, offset) => {
      const index = start + offset;
      const text = truncateToWidth(node.prefix + node.label, width, "…");
      if (index === selected && node.entry)
        return theme.bg(
          "selectedBg",
          theme.bold(text) +
            " ".repeat(Math.max(0, width - visibleWidth(text))),
        );
      if (!node.entry)
        return node.label === "system/" && !node.prefix.includes("    ")
          ? theme.faint(node.prefix) + theme.success(node.label)
          : theme.dim(text);
      return theme.faint(node.prefix) + node.label;
    });
  }

  protected bodyLines(width: number, room: number): string[] {
    if (!this.nodes.length)
      return [theme.dim("  No files in memory filesystem.")].slice(0, room);
    const entry = this.selectedEntry();
    if (this.open && entry)
      return this.scrollWindow(this.content(entry, width - 2), room).map(
        (line) => `${theme.faint("│")} ${line}`,
      );
    if (width < SPLIT_MIN_WIDTH) return this.treeLines(width, room);
    const left = Math.floor((width - 3) * 0.45);
    const right = width - left - 3;
    const tree = this.treeLines(left, room);
    const preview = entry ? this.content(entry, right) : [];
    const clipped =
      preview.length > room
        ? [
            ...preview.slice(0, room - 1),
            theme.faint(`...${preview.length - room + 1} more (enter to view)`),
          ]
        : preview;
    const lines: string[] = [];
    for (
      let row = 0;
      row < Math.max(tree.length, Math.min(clipped.length, room));
      row++
    ) {
      const cell = tree[row] ?? "";
      lines.push(
        `${cell}${" ".repeat(Math.max(0, left - visibleWidth(cell)))} ${theme.faint("│")} ${truncateToWidth(clipped[row] ?? "", right, "…")}`,
      );
    }
    return lines;
  }

  protected footerLines(): string[] {
    const entry = this.selectedEntry();
    if (this.open && entry)
      return [
        theme.faint(
          `${entry.content.length.toLocaleString()} chars · ↑↓ scroll · Esc back`,
        ),
      ];
    return [
      theme.faint(
        this.nodes.length
          ? "↑↓ navigate · Enter view · Esc close"
          : "Esc close",
      ),
    ];
  }
}
