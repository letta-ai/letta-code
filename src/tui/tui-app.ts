import {
  type Component,
  Container,
  ProcessTerminal,
  type Terminal,
  TuiAltScreen,
} from "@earendil-works/pi-tui";
import { isAskUserQuestions } from "@/ask-user-question";
import { sessionCommands } from "@/cli/app/terminal-commands";
import type { Approval, Snapshot } from "@/cli/app/terminal-snapshot";
import { copyToClipboard } from "@/cli/helpers/clipboard";
import { getRandomThinkingVerb } from "@/cli/helpers/thinking-messages";
import type { PermissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import { AgentSelector } from "@/tui/agent-selector";
import { ApprovalDialog } from "@/tui/approval-dialog";
import { createChatLayout, slotBudget } from "@/tui/chat-layout";
import { ComposerEditor } from "@/tui/composer";
import { ConversationSelector } from "@/tui/conversation-selector";
import type { DockDialog } from "@/tui/dialog-frame";
import { type FileDiff, previewDiffs } from "@/tui/diff-view";
import { HelpDialog } from "@/tui/help-dialog";
import { createKeyRouter, EXIT_ARM_MS } from "@/tui/key-router";
import {
  defaultLoginFlow,
  LoginDialog,
  type LoginFlow,
} from "@/tui/login-dialog";
import { MemoryViewer } from "@/tui/memory-viewer";
import { renderWelcome } from "@/tui/message-rows";
import { ModelSelector } from "@/tui/model-selector";
import {
  isStreaming,
  nextPermissionMode,
  presentFooter,
  presentQueue,
  presentTranscript,
  submissionIntent,
  unsupportedCommand,
} from "@/tui/presenter";
import { QuestionDialog } from "@/tui/question-dialog";
import { SessionAutocompleteProvider } from "@/tui/session-autocomplete";
import type { TuiHostOptions, TuiSession } from "@/tui/session-port";
import { SkillsDialog } from "@/tui/skills-dialog";
import { Footer, QueueBanner, StatusLine } from "@/tui/status-bar";
import { renderLiveSubagents } from "@/tui/subagent-rows";
import { editorTheme, theme } from "@/tui/theme";
import { TranscriptView, type ViewPrefs } from "@/tui/transcript-view";
import type { DiffPreview } from "@/types/protocol_v2";

const SERVER_DIFF_CACHE = 200;
const SPINNER_MS = 100;
const HINT_MS = 3000;
const COMPACT_DOCK_ROWS = 16;
const MODE_SETTLE_MS = 5000;

export type TuiAppOptions = TuiHostOptions & {
  terminal?: Terminal;
  openUrl?: (url: string) => void;
  loginFlow?: LoginFlow;
  effortCycleEnabled?: () => boolean;
  onPermissionModeChange?: (mode: PermissionMode) => void;
};

class Rendered implements Component {
  constructor(private readonly build: (width: number) => string[]) {}

  invalidate(): void {}

  render(width: number): string[] {
    return this.build(width);
  }
}

class DockSlot extends Container {
  constructor(private readonly budget: () => number) {
    super();
  }

  get current(): Component | undefined {
    return this.children[0];
  }

  set(component: Component): void {
    this.children = [component];
  }

  override render(width: number): readonly string[] {
    const current = this.current as Partial<DockDialog> | undefined;
    current?.setMaxRows?.(this.budget());
    return super.render(width);
  }
}

type CachedDialog = { key: unknown; dialog: DockDialog };

function readEffortCycle(): boolean {
  try {
    return settingsManager.getSettings().reasoningTabCycleEnabled === true;
  } catch {
    return false;
  }
}

export class TuiApp {
  readonly tui: TuiAltScreen;
  readonly editor: ComposerEditor;
  private readonly transcript: TranscriptView;
  private readonly queue = new QueueBanner(() => this.dockIsTight());
  private readonly status = new StatusLine(() => this.dockIsTight());
  private readonly footer = new Footer();
  private readonly slot: DockSlot;
  private readonly prefs: ViewPrefs = {
    reasoningExpanded: false,
    remindersExpanded: false,
    toolsExpanded: false,
  };
  private readonly serverDiffs = new Map<string, FileDiff[]>();
  private readonly dialogs = new Map<string, CachedDialog>();
  private readonly notices: string[] = [];
  private unsubscribe?: () => void;
  private spinner?: ReturnType<typeof setInterval>;
  private hintTimer?: ReturnType<typeof setTimeout>;
  private modeTimer?: ReturnType<typeof setTimeout>;
  private requestedMode?: PermissionMode;
  private epoch = -1;
  private streamStart = 0;
  private verb = "";
  private running = false;
  private resolveExit?: () => void;
  private readonly exited: Promise<void>;

  constructor(
    private readonly session: TuiSession,
    private readonly options: TuiAppOptions,
  ) {
    const terminal = options.terminal ?? new ProcessTerminal();
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.tui = new TuiAltScreen(terminal, false, undefined, {
      mouse: true,
      wheelScrollLines: "auto",
      openUrl: options.openUrl,
      searchMatchStyle: theme.underline,
      searchCurrentMatchStyle: (text) => theme.bold(theme.inverse(text)),
      scrollToEndIndicator: () =>
        theme.bg("selectedBg", " ↓ Jump to latest message · ctrl+end "),
      copySelection: async (text) => {
        try {
          return copyToClipboard(text);
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    });
    if (options.updateNotification)
      this.notices.push(`Update available: ${options.updateNotification}`);
    this.editor = new ComposerEditor(this.tui, editorTheme(), { paddingX: 1 });
    this.editor.setAutocompleteProvider(
      new SessionAutocompleteProvider(
        () => sessionCommands(this.session.snapshot().device?.raw),
        (query) => this.session.searchFiles(query),
      ),
    );
    this.editor.onSubmitText = (text) => void this.submit(text);
    const welcome = new Rendered((width) => {
      const state = this.session.snapshot();
      return renderWelcome(
        {
          model: this.session.modelDisplayName,
          connection:
            options.connectionMode === "remote"
              ? "Remote"
              : options.embeddedCloud || options.connectionMode === "cloud"
                ? "Cloud"
                : "Local",
          location: state.device?.workingDirectory ?? undefined,
          connecting: state.status === "connecting",
          notices: this.notices,
        },
        width,
      );
    });
    const live = new Rendered((width) =>
      renderLiveSubagents(
        this.session.snapshot().subagents ?? [],
        width,
        this.prefs.toolsExpanded,
      ),
    );
    this.transcript = new TranscriptView(
      welcome,
      {
        prefs: this.prefs,
        serverDiffs: (id) => this.serverDiffs.get(id),
      },
      live,
    );
    this.slot = new DockSlot(() => this.slotRows());
    this.slot.set(this.editor);
    const layout = createChatLayout({
      document: this.transcript,
      queue: this.queue,
      status: this.status,
      slot: this.slot,
      footer: this.footer,
    });
    this.tui.setLayoutRoot(layout.root);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener(
      createKeyRouter(
        () => {
          const state = this.session.snapshot();
          return {
            dialogActive: this.slot.current !== this.editor,
            online: state.status === "online",
            offline: state.status === "offline",
            turnActive: isStreaming(state),
            editorEmpty: this.editor.isEmpty(),
            autocompleteOpen: this.editor.isShowingAutocomplete(),
            queuedRecall: this.session.queuedInput !== undefined,
            effortCycle: (options.effortCycleEnabled ?? readEffortCycle)(),
          };
        },
        {
          exit: () => this.exit(),
          armExit: () => this.hint("Press Ctrl+C again to exit", EXIT_ARM_MS),
          clearEditor: () => {
            this.editor.takeDraft();
            this.tui.requestRender();
          },
          interrupt: () => void this.session.interrupt(),
          cyclePermissionMode: () => this.cyclePermissionMode(),
          cycleEffort: () => void this.session.selectModel(),
          toggleReasoning: () => this.toggle("reasoningExpanded"),
          toggleReminders: () => this.toggle("remindersExpanded"),
          toggleToolOutput: () => this.toggle("toolsExpanded"),
          recallQueued: () =>
            void this.session.recallQueued().then((text) => {
              if (text && this.editor.isEmpty()) this.editor.setText(text);
              this.tui.requestRender();
            }),
          reconnect: () => void this.session.connect(),
        },
      ),
    );
  }

  private dockIsTight(): boolean {
    return (
      this.slot.current !== this.editor &&
      this.tui.terminal.rows < COMPACT_DOCK_ROWS
    );
  }

  private slotRows(): number {
    const { rows, columns } = this.tui.terminal;
    const reserved =
      this.footer.render(columns).length +
      this.status.render(columns).length +
      this.queue.render(columns).length;
    return slotBudget(rows, reserved);
  }

  private cyclePermissionMode(): void {
    const current =
      this.requestedMode ?? this.session.snapshot().device?.permissionMode;
    if (!current) return;
    const next = nextPermissionMode(current);
    this.requestedMode = next;
    clearTimeout(this.modeTimer);
    this.modeTimer = setTimeout(() => {
      this.requestedMode = undefined;
      if (this.running) this.sync();
    }, MODE_SETTLE_MS);
    this.options.onPermissionModeChange?.(next);
    void this.session.setPermissionMode(next);
    this.sync();
  }

  private toggle(key: keyof ViewPrefs): void {
    this.prefs[key] = !this.prefs[key];
    this.transcript.refresh();
    this.tui.requestRender();
  }

  addNotice(text: string): void {
    this.notices.push(text);
    this.tui.requestRender();
  }

  hint(text: string, durationMs = HINT_MS): void {
    clearTimeout(this.hintTimer);
    this.footer.setHint(text);
    this.tui.requestRender();
    this.hintTimer = setTimeout(() => {
      this.footer.setHint(undefined);
      if (this.running) this.tui.requestRender();
    }, durationMs);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.session.subscribe(() => this.sync());
    this.sync();
    this.tui.start();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.unsubscribe?.();
    clearInterval(this.spinner);
    clearTimeout(this.hintTimer);
    clearTimeout(this.modeTimer);
    this.spinner = undefined;
    for (const { dialog } of this.dialogs.values()) dialog.dispose?.();
    this.dialogs.clear();
    this.tui.stop({ preserveScreen: true });
  }

  exit(): void {
    this.stop();
    this.resolveExit?.();
  }

  waitUntilExit(): Promise<void> {
    return this.exited;
  }

  async submit(raw: string): Promise<void> {
    const state = this.session.snapshot();
    let intent: ReturnType<typeof submissionIntent>;
    try {
      intent = submissionIntent(
        raw,
        presentQueue(state).some((row) => row.paused),
      );
    } catch (error) {
      this.hint(error instanceof Error ? error.message : String(error));
      return;
    }
    if (intent.type === "none") return;
    if (intent.type === "exit") {
      this.exit();
      return;
    }
    if (state.status !== "online") {
      this.hint("Not connected. Your draft is kept.");
      return;
    }
    if (intent.type === "resume_queue") {
      await this.session.send("/queue resume");
      return;
    }
    const unsupported = unsupportedCommand(intent.text, state.device?.raw);
    if (unsupported) {
      this.hint(`/${unsupported} is not available in this terminal yet`);
      return;
    }
    this.editor.addToHistory(raw.trim());
    this.editor.takeDraft();
    this.tui.requestRender();
    const before = state.error;
    await this.session.send(intent.text, intent.content);
    const after = this.session.snapshot();
    if (
      after.status !== "online" ||
      (after.error !== undefined && after.error !== before)
    ) {
      this.editor.restoreDraft(raw);
      this.tui.requestRender();
    }
  }

  private dialog<T extends DockDialog>(
    name: string,
    key: unknown,
    create: () => T,
  ): T {
    const cached = this.dialogs.get(name);
    if (cached && cached.key === key) return cached.dialog as T;
    cached?.dialog.dispose?.();
    const dialog = create();
    this.dialogs.set(name, { key, dialog });
    return dialog;
  }

  private drop(name: string): void {
    const cached = this.dialogs.get(name);
    if (!cached) return;
    cached.dialog.dispose?.();
    this.dialogs.delete(name);
  }

  private approvalDialog(request: Approval, state: Snapshot): DockDialog {
    return this.dialog("approval", request, () =>
      request.name === "AskUserQuestion" &&
      isAskUserQuestions(request.input.questions)
        ? new QuestionDialog(
            request.input.questions,
            (answers) =>
              this.session.decide(request, {
                behavior: "allow",
                updatedInput: { ...request.input, answers },
              }),
            () =>
              this.session.decide(request, {
                behavior: "deny",
                message: "Question dismissed",
              }),
          )
        : new ApprovalDialog(
            request,
            this.session,
            state.device?.workingDirectory ?? "",
            () => Math.max(0, this.session.snapshot().approvals.length - 1),
          ),
    );
  }

  private activeDialog(state: Snapshot): DockDialog | undefined {
    const render = () => this.tui.requestRender();
    const [request] = state.approvals;
    const question = state.question;
    const picker = state.picker;
    let active: DockDialog | undefined;
    const claim = (dialog: DockDialog) => {
      active ??= dialog;
    };
    if (request) claim(this.approvalDialog(request, state));
    else this.drop("approval");
    if (question)
      claim(
        this.dialog(
          "question",
          question.toolCallId,
          () =>
            new QuestionDialog(
              question.questions,
              (answers) => void this.session.answer(question, answers),
              () => void this.session.answer(question),
            ),
        ),
      );
    else this.drop("question");
    if (state.login)
      claim(
        this.dialog(
          "login",
          true,
          () =>
            new LoginDialog(
              this.options.loginFlow ??
                defaultLoginFlow(this.options.openUrl ?? (() => {})),
              () => this.session.closeLogin(),
              render,
            ),
        ),
      );
    else this.drop("login");
    if (state.help)
      claim(
        this.dialog(
          "help",
          true,
          () =>
            new HelpDialog(sessionCommands(state.device?.raw), () =>
              this.session.closeHelp(),
            ),
        ),
      );
    else this.drop("help");
    if (picker?.kind === "model") {
      const selector = this.dialog(
        "picker",
        "model",
        () =>
          new ModelSelector({
            select: (selection) => void this.session.selectModel(selection),
            cancel: () => this.session.closePicker(),
            refresh: () => this.session.refreshModelPicker(),
          }),
      );
      selector.update(state);
      claim(selector);
    } else if (picker?.kind === "agents")
      claim(
        this.dialog(
          "picker",
          "agents",
          () => new AgentSelector(this.session, state.agentId ?? "", render),
        ),
      );
    else if (picker?.kind === "resume")
      claim(
        this.dialog(
          "picker",
          "resume",
          () =>
            new ConversationSelector(
              this.session,
              state.agentId ?? "",
              state.agentName,
              render,
            ),
        ),
      );
    else this.drop("picker");
    if (state.skills) {
      const skills = this.dialog(
        "skills",
        true,
        () => new SkillsDialog(this.session),
      );
      skills.update(state.skills);
      claim(skills);
    } else this.drop("skills");
    const memory = state.memory;
    if (memory)
      claim(
        this.dialog(
          "memory",
          memory.entries,
          () =>
            new MemoryViewer(memory.entries, () => this.session.closeMemory()),
        ),
      );
    else this.drop("memory");
    return active;
  }

  private rememberDiffs(state: Snapshot): void {
    for (const approval of state.approvals) {
      const id = approval.context?.toolCallId;
      const previews = approval.context?.diffs as DiffPreview[] | undefined;
      if (!id || !previews?.length || this.serverDiffs.has(id)) continue;
      this.serverDiffs.set(id, previewDiffs(previews));
      if (this.serverDiffs.size > SERVER_DIFF_CACHE) {
        const oldest = this.serverDiffs.keys().next().value;
        if (oldest !== undefined) this.serverDiffs.delete(oldest);
      }
    }
  }

  private sync(): void {
    const state = this.session.snapshot();
    if (state.epoch !== this.epoch) {
      if (this.epoch !== -1) {
        this.transcript.reset();
        this.tui.resetTextSelection();
      }
      this.epoch = state.epoch;
    }
    this.rememberDiffs(state);
    this.transcript.setItems(
      presentTranscript(state, {
        lifecycle: this.session.rowLifecycle,
        approvedArguments: this.session.approvedArguments,
        initialName: this.options.initialName,
      }),
    );
    this.queue.setRows(presentQueue(state));
    const streaming = isStreaming(state);
    const interrupting =
      state.turnActive && state.activity === "Interrupt requested";
    if (streaming && !this.streamStart) {
      this.streamStart = Date.now();
      this.verb = getRandomThinkingVerb();
    } else if (!streaming && !interrupting) this.streamStart = 0;
    this.status.setModel({
      streaming,
      interrupting,
      agentName: state.agentName ?? this.options.initialName,
      verb: this.verb,
      startedAt: this.streamStart || Date.now(),
      bytes: state.turnBytes,
      activity: state.activity?.startsWith("Resumed")
        ? state.activity
        : undefined,
    });
    if (state.device?.permissionMode === this.requestedMode)
      this.requestedMode = undefined;
    const footer = presentFooter(
      state,
      this.session.modelDisplayName,
      this.options.initialName,
    );
    this.footer.setModel(
      this.requestedMode
        ? { ...footer, permissionMode: this.requestedMode }
        : footer,
    );
    const target = this.activeDialog(state) ?? this.editor;
    if (this.slot.current !== target) {
      this.slot.set(target);
      this.tui.setFocus(target);
    }
    const animate = this.running && (streaming || interrupting);
    if (animate && !this.spinner)
      this.spinner = setInterval(() => {
        this.status.tick();
        this.tui.requestRender();
      }, SPINNER_MS);
    else if (!animate && this.spinner) {
      clearInterval(this.spinner);
      this.spinner = undefined;
    }
    if (this.running) this.tui.requestRender();
  }
}
