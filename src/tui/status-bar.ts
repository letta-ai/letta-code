import {
  type Component,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  bytesToTokens,
  formatCompact,
  formatElapsedLabel,
} from "@/cli/helpers/format";
import { CLI_GLYPHS } from "@/cli/helpers/glyphs";
import type { PermissionMode } from "@/permissions/mode";
import { QUEUE_MAX_ROWS } from "@/tui/chat-layout";
import type { FooterModel, QueueRow } from "@/tui/presenter";
import { sanitizeLine } from "@/tui/sanitize";
import { theme } from "@/tui/theme";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class QueueBanner implements Component {
  private rows: QueueRow[] = [];

  constructor(private readonly hidden: () => boolean = () => false) {}

  setRows(rows: QueueRow[]): void {
    this.rows = rows;
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (!this.rows.length || this.hidden()) return [];
    const paused = this.rows.some((row) => row.paused);
    const room = QUEUE_MAX_ROWS - 1;
    const shown = this.rows.slice(0, this.rows.length > room ? room - 1 : room);
    const lines = shown.map((row) =>
      theme.dim(
        truncateToWidth(
          `${row.paused ? "○" : CLI_GLYPHS.prompt} ${sanitizeLine(row.text)}`,
          width,
          "…",
        ),
      ),
    );
    if (shown.length < this.rows.length)
      lines.push(theme.faint(`  …and ${this.rows.length - shown.length} more`));
    lines.push(
      theme.faint(
        truncateToWidth(
          paused
            ? `${CLI_GLYPHS.bullet} Queue paused. Enter to resume, or type to send with your next message.`
            : "  ↑ to edit queued message",
          width,
          "…",
        ),
      ),
    );
    return lines;
  }
}

export type StatusModel = {
  streaming: boolean;
  interrupting: boolean;
  agentName?: string;
  verb: string;
  startedAt: number;
  bytes: number;
  activity?: string;
};

export class StatusLine implements Component {
  private model?: StatusModel;
  private frame = 0;

  constructor(
    private readonly hidden: () => boolean = () => false,
    private readonly now: () => number = Date.now,
  ) {}

  setModel(model: StatusModel | undefined): void {
    this.model = model;
  }

  tick(): void {
    this.frame = (this.frame + 1) % SPINNER.length;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const model = this.model;
    if (!model || this.hidden()) return [];
    if (!model.streaming && !model.interrupting) {
      return model.activity
        ? [theme.dim(truncateToWidth(sanitizeLine(model.activity), width, "…"))]
        : [];
    }
    const elapsed = this.now() - model.startedAt;
    const tokens = bytesToTokens(model.bytes);
    const details = model.interrupting
      ? "interrupting…"
      : [
          `${theme.bold("esc")} to interrupt`,
          ...(elapsed >= 60_000 ? [formatElapsedLabel(elapsed)] : []),
          ...(tokens > 100 ? [`${formatCompact(tokens)} ↓`] : []),
        ].join(" · ");
    const name = model.agentName
      ? `${theme.bold(sanitizeLine(model.agentName))} `
      : "";
    const line = `${theme.accent(SPINNER[this.frame] ?? "•")} ${theme.accent(name + model.verb)} ${theme.faint(`(${details})`)}`;
    return [truncateToWidth(line, width, "…")];
  }
}

export function permissionModeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "acceptEdits":
      return theme.accent("⏵⏵ accept edits");
    case "standard":
      return theme.fg("accentLight", "▶ standard (request approval) mode");
    case "strict":
      return theme.error("🔒 strict (all tools require approval)");
    default:
      return theme.success("⚡︎unrestricted mode");
  }
}

export class Footer implements Component {
  private model?: FooterModel;
  private hint?: string;

  setModel(model: FooterModel): void {
    this.model = model;
  }

  setHint(hint: string | undefined): void {
    this.hint = hint;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const model = this.model;
    if (!model) return [""];
    const left = this.hint
      ? theme.dim(this.hint)
      : model.status === "connecting"
        ? theme.dim("Connecting…")
        : model.status === "offline"
          ? theme.warning("Disconnected · r to reconnect")
          : model.permissionMode
            ? `${permissionModeLabel(model.permissionMode)}${theme.faint(" (shift+tab to cycle)")}`
            : "";
    const modelText = model.model
      ? sanitizeLine(model.model) + (model.effort ? ` (${model.effort})` : "")
      : "";
    const name = sanitizeLine(model.agentName ?? "");
    const nameRoom = Math.max(6, Math.floor(width * 0.25));
    const right = [
      name ? theme.accent(truncateToWidth(name, nameRoom, "…")) : "",
      modelText ? theme.dim(modelText) : "",
    ]
      .filter(Boolean)
      .join(theme.faint(" · "));
    const rightWidth = visibleWidth(right);
    if (rightWidth + 2 >= width)
      return [truncateToWidth(this.hint ? left : right, width, "…")];
    const leftRoom = width - rightWidth - 2;
    const leftFit =
      visibleWidth(left) > leftRoom
        ? truncateToWidth(
            this.hint || model.status !== "online" || !model.permissionMode
              ? left
              : permissionModeLabel(model.permissionMode),
            leftRoom,
            "…",
          )
        : left;
    const gap = Math.max(2, width - visibleWidth(leftFit) - rightWidth);
    return [leftFit + " ".repeat(gap) + right];
  }
}
