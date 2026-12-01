import { isAbsolute, relative } from "node:path";
import {
  getKeybindings,
  Input,
  matchesKey,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Approval } from "@/cli/app/terminal-snapshot";
import { parsePatchOperations } from "@/cli/helpers/format-args-display";
import { highlightCommand } from "@/cli/helpers/syntax-highlight";
import {
  isFileEditTool,
  isFileWriteTool,
  isPatchTool,
  isShellTool,
  isTaskTool,
} from "@/cli/helpers/tool-name-mapping";
import { DialogFrame } from "@/tui/dialog-frame";
import {
  argumentDiffs,
  type FileDiff,
  previewDiffs,
  renderFileDiffs,
  spansToAnsi,
} from "@/tui/diff-view";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { theme } from "@/tui/theme";
import type { DiffPreview } from "@/types/protocol_v2";

type Option = "allow" | "always" | "deny";

const DENY_PLACEHOLDER = "No, and tell Letta Code what to do differently";
export const DENIED_BY_USER = "Denied by user";

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function relativePath(path: string, workingDirectory: string): string {
  if (!path || !isAbsolute(path) || !workingDirectory) return path;
  const rel = relative(workingDirectory, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

export function approvalDiffs(request: Approval): FileDiff[] {
  const previews = request.context?.diffs as DiffPreview[] | undefined;
  return previews?.length
    ? previewDiffs(previews)
    : argumentDiffs(request.name, request.input);
}

export class ApprovalDialog extends DialogFrame {
  private readonly options: Option[];
  private selected = 0;
  private decided = false;
  private readonly reason = new Input({
    prompt: "",
    placeholder: DENY_PLACEHOLDER,
    placeholderStyle: theme.dim,
  });
  private readonly diffs: FileDiff[];

  constructor(
    readonly request: Approval,
    private readonly session: Pick<TuiSession, "decide" | "snapshot">,
    private readonly workingDirectory: string,
    private readonly pending: () => number = () => 0,
  ) {
    super();
    this.options = request.context?.permissionSuggestions?.[0]
      ? ["allow", "always", "deny"]
      : ["allow", "deny"];
    this.diffs = this.isFileTool() ? approvalDiffs(request) : [];
    this.reason.onSubmit = (value) =>
      this.decide({
        behavior: "deny",
        message: value.trim() || DENIED_BY_USER,
      });
  }

  private isFileTool(): boolean {
    const { name } = this.request;
    return isFileEditTool(name) || isFileWriteTool(name) || isPatchTool(name);
  }

  protected override onFocusChange(focused: boolean): void {
    this.reason.focused = focused && this.current() === "deny";
  }

  private current(): Option {
    return this.options[this.selected] ?? "allow";
  }

  private decide(response: Parameters<TuiSession["decide"]>[1]): void {
    if (this.decided || this.session.snapshot().approvals[0] !== this.request)
      return;
    this.decided = true;
    this.session.decide(this.request, response);
  }

  private choose(option: Option): void {
    if (option === "allow") this.decide({ behavior: "allow" });
    else if (option === "always") {
      const suggestion = this.request.context?.permissionSuggestions?.[0];
      if (suggestion)
        this.decide({ behavior: "allow", updatedPermissions: [suggestion.id] });
    } else
      this.decide({
        behavior: "deny",
        message: this.reason.getValue().trim() || DENIED_BY_USER,
      });
  }

  private select(index: number): void {
    this.selected = Math.max(0, Math.min(index, this.options.length - 1));
    this.reason.focused = this.focused && this.current() === "deny";
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, "ctrl+c")) {
      this.decide({ behavior: "deny", message: DENIED_BY_USER });
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.current() === "deny" && this.reason.getValue())
        this.reason.setValue("");
      else this.decide({ behavior: "deny", message: DENIED_BY_USER });
      return;
    }
    if (this.handleScrollKey(data)) return;
    if (kb.matches(data, "tui.select.up")) {
      this.select(this.selected - 1);
      return;
    }
    if (kb.matches(data, "tui.select.down") || matchesKey(data, "tab")) {
      this.select((this.selected + 1) % this.options.length);
      return;
    }
    if (this.current() === "deny") {
      this.reason.handleInput(data);
      return;
    }
    if (kb.matches(data, "tui.select.confirm")) {
      this.choose(this.current());
      return;
    }
    const digit = Number(data);
    if (data.length === 1 && digit >= 1 && digit <= this.options.length) {
      const option = this.options[digit - 1];
      if (option === "deny") this.select(digit - 1);
      else if (option) this.choose(option);
    }
  }

  protected title(): string {
    const { name, input } = this.request;
    const waiting = this.pending();
    const suffix = waiting > 0 ? ` (+${waiting} waiting)` : "";
    if (isShellTool(name)) return `Run this command?${suffix}`;
    if (isTaskTool(name)) return `Dispatch subagent?${suffix}`;
    if (isPatchTool(name)) {
      const count = parsePatchOperations(text(input.input)).length;
      return (
        (count > 1 ? `Apply patch to ${count} files?` : "Apply patch?") + suffix
      );
    }
    if (this.isFileTool()) {
      const path = sanitizeLine(
        relativePath(
          text(input.file_path ?? input.path),
          this.workingDirectory,
        ),
      );
      return `${isFileWriteTool(name) ? "Write to" : "Update"} ${path}?${suffix}`;
    }
    return `Run ${sanitizeLine(name)}?${suffix}`;
  }

  protected headerLines(): string[] {
    return [];
  }

  private detail(width: number): string[] {
    const { name, input } = this.request;
    const room = Math.max(8, width - 2);
    if (isShellTool(name)) {
      const command = Array.isArray(input.command)
        ? input.command.join(" ")
        : text(input.command ?? input.cmd);
      const lines = highlightCommand(sanitizeText(command)).flatMap(
        (spans, index) =>
          wrapTextWithAnsi(spansToAnsi(spans), room).map(
            (line, part) =>
              (index === 0 && part === 0 ? theme.accent("$ ") : "  ") + line,
          ),
      );
      const description = sanitizeLine(text(input.description));
      return description ? [...lines, theme.dim(`  ${description}`)] : lines;
    }
    if (this.diffs.length) return renderFileDiffs(this.diffs, width);
    if (isTaskTool(name)) {
      const head = `${theme.accentBold(sanitizeLine(text(input.subagent_type) || "agent"))} ${theme.dim("—")} ${sanitizeLine(text(input.description))}`;
      return [
        head,
        ...wrapTextWithAnsi(theme.dim(sanitizeText(text(input.prompt))), room),
      ];
    }
    return wrapTextWithAnsi(
      theme.dim(sanitizeText(JSON.stringify(input, null, 2))),
      room,
    );
  }

  protected bodyLines(width: number, room: number): string[] {
    return this.scrollWindow(this.detail(width), room);
  }

  protected footerLines(width: number): string[] {
    const suggestion = this.request.context?.permissionSuggestions?.[0];
    const rows = this.options.map((option, index) => {
      const active = index === this.selected;
      const lead = `${active ? "❯" : " "} ${index + 1}. `;
      if (option === "deny") {
        const field = active
          ? this.reason.render(Math.max(8, width - lead.length))[0]
          : theme.dim(this.reason.getValue() || DENY_PLACEHOLDER);
        return (active ? theme.accent(lead) : lead) + field;
      }
      const label =
        option === "allow"
          ? "Yes"
          : sanitizeLine(suggestion?.text ?? "Yes, always");
      return active ? theme.accent(lead + label) : lead + label;
    });
    const scroll = this.overflow > 0 ? " · PgUp/PgDn scroll" : "";
    const hint =
      this.current() === "deny"
        ? this.reason.getValue()
          ? "Enter to submit · Esc to clear"
          : "Type reason · Enter to deny · Esc to cancel"
        : `Enter to select · Esc to cancel${scroll}`;
    return [...rows, theme.faint(hint)];
  }
}
