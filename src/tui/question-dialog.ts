import {
  getKeybindings,
  Input,
  matchesKey,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AskUserQuestion } from "@/ask-user-question";
import { DialogFrame } from "@/tui/dialog-frame";
import { sanitizeLine, sanitizeText } from "@/tui/sanitize";
import { theme } from "@/tui/theme";

type Row =
  | { kind: "option"; index: number }
  | { kind: "other" }
  | { kind: "submit" };

export class QuestionDialog extends DialogFrame {
  private index = 0;
  private selected = 0;
  private checked = new Set<number>();
  private readonly answers: Record<string, string> = {};
  private other = this.createOther();
  private done = false;

  constructor(
    private readonly questions: readonly AskUserQuestion[],
    private readonly onSubmit: (answers: Record<string, string>) => void,
    private readonly onCancel: () => void,
  ) {
    super();
  }

  private createOther(): Input {
    const input = new Input({
      prompt: "",
      placeholder: "Type something.",
      placeholderStyle: theme.dim,
    });
    input.onSubmit = () => this.confirm();
    return input;
  }

  private question(): AskUserQuestion {
    return this.questions[this.index] as AskUserQuestion;
  }

  private rows(): Row[] {
    const question = this.question();
    return [
      ...question.options.map((_, index): Row => ({ kind: "option", index })),
      { kind: "other" },
      ...(question.multiSelect ? [{ kind: "submit" } as Row] : []),
    ];
  }

  private current(): Row {
    return this.rows()[this.selected] ?? { kind: "other" };
  }

  protected override onFocusChange(focused: boolean): void {
    this.other.focused = focused && this.current().kind === "other";
  }

  private select(index: number): void {
    const count = this.rows().length;
    this.selected = ((index % count) + count) % count;
    this.other.focused = this.focused && this.current().kind === "other";
  }

  private finish(answer: string): void {
    this.answers[this.question().question] = answer;
    if (this.index + 1 < this.questions.length) {
      this.index++;
      this.selected = 0;
      this.scrollTop = 0;
      this.checked = new Set();
      this.other = this.createOther();
      return;
    }
    if (this.done) return;
    this.done = true;
    this.onSubmit({ ...this.answers });
  }

  private cancel(): void {
    if (this.done) return;
    this.done = true;
    this.onCancel();
  }

  private confirm(): void {
    const question = this.question();
    const row = this.current();
    const custom = this.other.getValue().trim();
    if (!question.multiSelect) {
      if (row.kind === "option")
        this.finish(question.options[row.index]?.label ?? "");
      else if (custom) this.finish(custom);
      return;
    }
    if (row.kind === "option") {
      if (this.checked.has(row.index)) this.checked.delete(row.index);
      else this.checked.add(row.index);
      return;
    }
    if (row.kind === "other" && !custom) return;
    const labels = question.options
      .filter((_, index) => this.checked.has(index))
      .map((option) => option.label);
    if (custom) labels.push(custom);
    if (labels.length) this.finish(labels.join(", "));
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    const row = this.current();
    if (matchesKey(data, "ctrl+c")) {
      this.cancel();
    } else if (matchesKey(data, "escape")) {
      if (row.kind === "other" && this.other.getValue())
        this.other.setValue("");
      else this.cancel();
    } else if (kb.matches(data, "tui.select.up")) {
      this.select(this.selected - 1);
    } else if (kb.matches(data, "tui.select.down") || matchesKey(data, "tab")) {
      this.select(this.selected + 1);
    } else if (row.kind === "other") {
      this.other.handleInput(data);
    } else if (
      kb.matches(data, "tui.select.confirm") ||
      (data === " " && this.question().multiSelect)
    ) {
      this.confirm();
    } else {
      const digit = Number(data);
      const count = this.question().options.length;
      if (data.length === 1 && digit >= 1 && digit <= count) {
        this.select(digit - 1);
        this.confirm();
      }
    }
  }

  protected title(): string {
    const header = sanitizeLine(this.question().header) || "Question";
    return this.questions.length > 1
      ? `${header} (${this.index + 1} of ${this.questions.length})`
      : header;
  }

  protected headerLines(width: number): string[] {
    return wrapTextWithAnsi(
      theme.bold(sanitizeText(this.question().question)),
      Math.max(8, width),
    ).slice(0, 3);
  }

  protected bodyLines(width: number, room: number): string[] {
    const question = this.question();
    const lines: string[] = [];
    let focusLine = 0;
    for (const [position, row] of this.rows().entries()) {
      const active = position === this.selected;
      if (active) focusLine = lines.length;
      const pointer = active ? theme.accent("❯") : " ";
      if (row.kind === "submit") {
        lines.push(
          `${pointer} ${active ? theme.accentBold("Submit") : theme.bold("Submit")}`,
        );
        continue;
      }
      const number =
        row.kind === "option" ? row.index + 1 : question.options.length + 1;
      const box =
        question.multiSelect && row.kind === "option"
          ? this.checked.has(row.index)
            ? `${theme.success("[✓]")} `
            : "[ ] "
          : "";
      const lead = `${pointer} ${number}. ${box}`;
      if (row.kind === "other") {
        const leadWidth = 5 + (box ? 4 : 0);
        lines.push(
          lead +
            (active
              ? (this.other.render(Math.max(8, width - leadWidth))[0] ?? "")
              : theme.dim(this.other.getValue() || "Type something.")),
        );
        continue;
      }
      const option = question.options[row.index];
      const label = sanitizeLine(option?.label);
      lines.push(lead + (active ? theme.accentBold(label) : label));
      const description = sanitizeLine(option?.description);
      if (description)
        for (const wrapped of wrapTextWithAnsi(
          theme.dim(description),
          Math.max(8, width - 5),
        ))
          lines.push(`     ${wrapped}`);
    }
    this.reveal(focusLine, room);
    return this.scrollWindow(lines, room);
  }

  protected footerLines(): string[] {
    return [
      theme.faint(
        `${this.question().multiSelect ? "Enter to toggle" : "Enter to select"} · ↑↓ to navigate · Esc to cancel`,
      ),
    ];
  }
}
