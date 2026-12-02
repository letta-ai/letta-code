import * as pi from "@earendil-works/pi-tui";
import { isAskUserQuestions } from "@/ask-user-question";

import { copyToClipboard } from "@/cli/helpers/clipboard";
import { getGitContextAsync } from "@/cli/helpers/git-context";
import { resolvePlaceholders } from "@/cli/helpers/paste-registry";
import type { PermissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import { ApprovalDialog } from "@/tui/approval-dialog";
import { createChatLayout, slotBudget } from "@/tui/chat-layout";
import { ComposerEditor } from "@/tui/composer";
import { LoginDialog } from "@/tui/login-dialog";
import * as input from "@/tui/presenter";
import { QuestionDialog } from "@/tui/question-dialog";
import { sanitizeLine } from "@/tui/sanitize";
import { sessionAutocomplete } from "@/tui/session-autocomplete";
import * as pickers from "@/tui/session-pickers";
import type { TuiHostOptions, TuiSession } from "@/tui/session-port";
import { footerLines } from "@/tui/status-bar";
import { editorTheme, theme } from "@/tui/theme";
import * as messages from "@/tui/transcript";
import type { DiffPreview } from "@/types/protocol_v2";

interface DockDialog extends pi.Component {
  setMaxRows(rows: number): void;
  dispose?(): void;
}

export type TuiAppOptions = TuiHostOptions & {
  terminal?: pi.Terminal;
  openUrl?: (url: string) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
};

const widget = (render: pi.Component["render"]): pi.Component => ({
  render,
  invalidate() {},
});
export class TuiApp {
  readonly tui: pi.TuiAltScreen;
  readonly editor: ComposerEditor;
  private readonly done = Promise.withResolvers<void>();
  private stopListening?: () => void;
  private refresh: () => void;
  private closeDialogs: () => void;
  private message = "";
  private hintTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private session: TuiSession,
    options: TuiAppOptions,
  ) {
    const terminal = options.terminal ?? new pi.ProcessTerminal();
    const ui = new pi.TuiAltScreen(terminal, false, undefined, {
      mouse: true,
      openUrl: options.openUrl,
      copySelection: async (s) => copyToClipboard(s),
    });
    this.tui = ui;
    const editor = new ComposerEditor(ui, editorTheme);
    this.editor = editor;
    const view: messages.ViewPrefs = {};
    const diffs = new Map<string, string[]>();

    const connection = options.embeddedCloud ? "cloud" : options.connectionMode;
    const welcome = widget((w) =>
      messages.renderWelcome(connection, options.updateNotification, w),
    );
    const transcript = new pi.Container();
    let active: DockDialog | undefined;
    let cwd: string | undefined;
    let branch = "";
    let epoch = -1;
    const queue = widget((width) => {
      if (active && terminal.rows < 16) return [];
      return input.queueLines(session.snapshot(), width);
    });
    const slot = widget((width) => {
      const rows = slotBudget(terminal.rows, 2 + queue.render(width).length);
      active?.setMaxRows(rows);
      return (active ?? editor).render(width).slice(-rows);
    });
    const footer = widget((w) => footerLines(session, w, this.message, branch));
    ui.setLayoutRoot(createChatLayout(transcript, queue, slot, footer));
    ui.setFocus(editor);
    editor.setAutocompleteProvider(sessionAutocomplete(session));
    editor.onSubmitText = (raw) => void this.submit(raw);

    let armed = 0;
    ui.addInputListener((data) => {
      if (
        pi.isKeyRelease(data) ||
        data.includes("\x1b[200~") ||
        data.startsWith("\x1b[<")
      )
        return;
      const key = pi.parseKey(data);
      if (
        pi.isKeyRepeat(data) &&
        (active ||
          key?.startsWith("ctrl+") ||
          ["enter", "escape", "shift+tab", "tab"].includes(key ?? ""))
      )
        return { consume: true };
      if (active) return;
      const state = session.snapshot();
      const empty = !editor.getText();
      const idle = empty && !editor.isShowingAutocomplete();
      if (key !== "ctrl+c") armed = 0;
      if (key === "ctrl+c") {
        if (state.status !== "online") this.exit();
        else if (!empty) editor.setText("");
        else if (Date.now() - armed <= 1000) this.exit();
        else {
          armed = Date.now();
          this.hint("Press Ctrl+C again to exit", 1000);
        }
      } else if (key === "ctrl+d" && empty) this.exit();
      else if (
        key === "escape" &&
        !editor.isShowingAutocomplete() &&
        input.isStreaming(state)
      )
        void session.interrupt();
      else if (key === "shift+tab") {
        const mode = input.nextPermissionMode(
          state.device?.permissionMode ?? "standard",
        );
        options.onPermissionModeChange?.(mode);
        void session.setPermissionMode(mode);
      } else if (
        key === "tab" &&
        idle &&
        settingsManager.isReady &&
        settingsManager.getSettings().reasoningTabCycleEnabled
      )
        void session.selectModel();
      else if (key === "ctrl+t" || key === "ctrl+r" || key === "ctrl+o") {
        const pref =
          key === "ctrl+t"
            ? "reasoningExpanded"
            : key === "ctrl+r"
              ? "remindersExpanded"
              : "toolsExpanded";
        view[pref] = !view[pref];
        this.refresh();
      } else if (key === "up" && idle && session.queuedInput)
        void session.recallQueued().then((raw) => {
          if (raw) editor.restoreDraft(raw);
          ui.requestRender();
        });
      else if (data === "r" && empty && state.status === "offline")
        void session.connect();
      else return;
      return { consume: true };
    });
    const cache = new Map<unknown, DockDialog>();
    this.closeDialogs = () => {
      for (const dialog of cache.values()) dialog.dispose?.();
      cache.clear();
    };
    const render = () => ui.requestRender();
    this.refresh = () => {
      const state = session.snapshot();
      if (epoch !== state.epoch) {
        epoch = state.epoch;
        diffs.clear();
        this.closeDialogs();
        ui.resetTextSelection();
      }
      for (const request of state.approvals) {
        const id = request.context?.toolCallId;
        if (id && request.context?.diffs && !diffs.has(id))
          diffs.set(
            id,
            messages.previewDiffs(request.context.diffs as DiffPreview[]),
          );
      }
      transcript.children = [
        welcome,
        ...messages.transcriptRows(
          state,
          view,
          session.approvedArguments,
          diffs,
        ),
      ];
      const mode = state.device?.permissionMode;
      const effort = state.modelEffort;
      editor.borderColor = effort ? theme.accent : theme.dim;
      if (["high", "xhigh", "max"].includes(effort ?? ""))
        editor.borderColor = theme.accentBold;
      if (mode === "unrestricted") editor.borderColor = theme.warning;
      if (mode === "acceptEdits") editor.borderColor = theme.success;
      const path = state.device?.workingDirectory ?? undefined;
      if (path !== cwd) {
        cwd = path;
        branch = "";
        if (path && options.connectionMode === "embedded")
          void getGitContextAsync(path)
            .then((context) => {
              if (cwd === path && this.stopListening) {
                branch = context?.branch ?? "";
                render();
              }
            })
            .catch(() => {});
      }
      const { question, help, login, picker, skills, memory } = state;
      const request = state.approvals[0];
      const keys: unknown[] = [
        request,
        question?.toolCallId,
        login && "login",
        help && "help",
        picker,
        skills,
        memory?.entries,
      ];
      for (const [key, dialog] of cache)
        if (!keys.includes(key)) {
          dialog.dispose?.();
          cache.delete(key);
        }
      const key = keys.find(Boolean);
      let dialog = cache.get(key);
      if (key && !dialog) {
        if (
          request &&
          request.name === "AskUserQuestion" &&
          isAskUserQuestions(request.input.questions)
        ) {
          dialog = new QuestionDialog(request.input.questions, (answers) =>
            session.decide(
              request,
              answers
                ? {
                    behavior: "allow",
                    updatedInput: { ...request.input, answers },
                  }
                : { behavior: "deny", message: "Question dismissed" },
            ),
          );
        } else if (request)
          dialog = new ApprovalDialog(request, session, cwd ?? "");
        else if (question)
          dialog = new QuestionDialog(
            question.questions,
            (answers) => void session.answer(question, answers),
          );
        else if (login)
          dialog = new LoginDialog(
            options.openUrl,
            () => session.closeLogin(),
            render,
          );
        else if (help) dialog = new pickers.HelpDialog(session);
        else if (picker?.kind === "model")
          dialog = new pickers.ModelSelector(session);
        else if (picker)
          dialog = pickers.catalogPicker(session, picker.kind, render);
        else if (skills) dialog = new pickers.SkillsDialog(skills, session);
        else if (memory)
          dialog = new pickers.MemoryViewer(memory.entries, () =>
            session.closeMemory(),
          );
        if (dialog) cache.set(key, dialog);
      }

      if (active !== dialog) {
        active = dialog;
        ui.setFocus(active ?? editor);
      }
      render();
    };
  }

  hint(text: string, duration = 3000) {
    clearTimeout(this.hintTimer);
    this.message = sanitizeLine(text);
    this.tui.requestRender();
    this.hintTimer = setTimeout(() => {
      this.message = "";
      this.tui.requestRender();
    }, duration);
  }
  start() {
    if (this.stopListening) return;
    this.stopListening = this.session.subscribe(this.refresh);
    this.refresh();
    this.tui.start();
  }
  stop() {
    if (!this.stopListening) return;
    this.stopListening();
    this.stopListening = undefined;
    this.closeDialogs();
    clearTimeout(this.hintTimer);
    this.tui.stop({ preserveScreen: true });
  }
  exit() {
    this.stop();
    this.done.resolve();
  }
  waitUntilExit = () => this.done.promise;
  async submit(raw: string): Promise<void> {
    const state = this.session.snapshot();
    try {
      const text = resolvePlaceholders(raw).trimEnd();
      if (text === "/exit") return this.exit();
      if (state.status !== "online")
        return this.hint("Not connected. Your draft is kept.");
      if (!text) {
        if (state.pausedQueueIds?.length)
          await this.session.send("/queue resume");
        return;
      }
      const unsupported = input.unsupportedCommand(text, state.device?.raw);
      if (unsupported)
        return this.hint(`/${unsupported} is not available here`);
      const content = input.attachments(raw);
      this.editor.addToHistory(raw.trim());
      this.editor.setText("");
      this.tui.requestRender();
      await this.session.send(text, content);
      const after = this.session.snapshot();
      if (
        after.status !== "online" ||
        (after.error !== undefined && after.error !== state.error)
      ) {
        this.editor.restoreDraft(raw);
        this.tui.requestRender();
      }
    } catch (error) {
      this.editor.restoreDraft(raw);
      this.hint(String(error));
    }
  }
}
