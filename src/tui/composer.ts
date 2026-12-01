import {
  Editor,
  type EditorOptions,
  type EditorTheme,
  getKeybindings,
  type TUI,
} from "@earendil-works/pi-tui";

export class ComposerEditor extends Editor {
  onSubmitText?: (text: string) => void;

  constructor(tui: TUI, theme: EditorTheme, options?: EditorOptions) {
    super(tui, theme, options);
    this.disableSubmit = true;
  }

  override handleInput(data: string): void {
    if (
      !data.includes("\x1b[200~") &&
      getKeybindings().matches(data, "tui.input.submit")
    ) {
      const { line, col } = this.getCursor();
      const current = this.getLines()[line] ?? "";
      if (col > 0 && current[col - 1] === "\\") {
        this.disableSubmit = false;
        try {
          super.handleInput(data);
        } finally {
          this.disableSubmit = true;
        }
        return;
      }
      if (
        this.isShowingAutocomplete() &&
        this.confirmAutocomplete() === "applied"
      )
        return;
      this.onSubmitText?.(this.getExpandedText());
      return;
    }
    super.handleInput(data);
  }

  isEmpty(): boolean {
    return this.getText().length === 0;
  }

  takeDraft(): void {
    this.setText("");
  }

  restoreDraft(text: string): void {
    if (this.isEmpty()) this.setText(text);
  }
}
