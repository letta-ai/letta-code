import { Editor, getKeybindings } from "@earendil-works/pi-tui";

export class ComposerEditor extends Editor {
  onSubmitText?: (text: string) => void;
  override handleInput(data: string) {
    if (
      data.includes("\x1b[200~") ||
      !getKeybindings().matches(data, "tui.input.submit")
    )
      return super.handleInput(data);
    const { line, col } = this.getCursor();
    if (col > 0 && this.getLines()[line]?.[col - 1] === "\\")
      return super.handleInput(data);
    if (
      this.isShowingAutocomplete() &&
      this.confirmAutocomplete() === "applied"
    )
      return;
    this.onSubmitText?.(this.getExpandedText());
  }
  restoreDraft(text: string) {
    if (!this.getText()) this.setText(text);
  }
}
