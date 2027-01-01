import { FooterComponent } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/footer.js";
import { WorkingStatusIndicator } from "@earendil-works/pi-coding-agent/dist/modes/interactive/components/status-indicator.js";

import {
  type Component,
  Container,
  ProcessTerminal,
  ScrollView,
  Spacer,
  type Terminal,
  TuiAltScreen,
  truncateToWidth,
  VStack,
} from "@earendil-works/pi-tui";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import { sessionCommands, targetPickerKind } from "@/cli/app/terminal-commands";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import {
  isStreaming,
  nextPermissionMode,
  queueRows,
  submissionIntent,
  unsupportedCommand,
} from "@/cli/app/terminal-view-model";
import { copyToClipboard } from "@/cli/helpers/clipboard";
import { formatCompact } from "@/cli/helpers/format";
import {
  type ExecutionPhase,
  getPhaseVisual,
} from "@/cli/helpers/phase-visuals";
import {
  formatShimmer,
  SHIMMER_OFFSCREEN,
  startShimmer,
} from "@/cli/helpers/shimmer";
import {
  BRAILLE_ANIMATIONS,
  type BrailleAnimationKey,
  contextTierFromRatio,
  resolveAnimationKey,
} from "@/cli/helpers/spinner-animations";
import { getRandomThinkingVerb } from "@/cli/helpers/thinking-messages";
import type { PermissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import { ComposerEditor } from "@/tui/composer";
import { DIALOGS } from "@/tui/dialogs";
import { createKeyRouter, EXIT_ARM_MS } from "@/tui/key-router";
import { sanitizeLine, sanitizeStatusline } from "@/tui/sanitize";
import type {
  DialogHost,
  HostedDialog,
  TuiHostOptions,
  TuiSession,
} from "@/tui/session-port";
import { type ThemeColor, theme } from "@/tui/theme";
import { Transcript, type ViewPrefs } from "@/tui/transcript";
import { getVersion } from "@/version";

type FooterSession = ConstructorParameters<typeof FooterComponent>[0];
type FooterAdapter = {
  sessionManager: Pick<
    FooterSession["sessionManager"],
    "getEntryCount" | "getEntries" | "getLeafId" | "getCwd" | "getSessionName"
  > & { getSessionId(): string | undefined };
  state: {
    model?: { id: string; reasoning: boolean };
    thinkingLevel?: string | null;
  };
  modelRuntime: Pick<FooterSession["modelRuntime"], "isUsingSubscription">;
  getContextUsage: FooterSession["getContextUsage"];
};

const LOGO = [
  "  DFFFFF  ",
  "DF      DF",
  "DF  DF  DF",
  "DF      DF",
  "  DFFFFF  ",
];
const KEYS =
  "esc interrupt · shift+tab mode · ctrl+t thinking · ctrl+o tools · / commands · @ files";
const MODES: Record<string, [label: string, color: ThemeColor]> = {
  unrestricted: ["↯ unrestricted", "success"],
  acceptEdits: ["⏵⏵ accept edits", "accent"],
  standard: ["▶ standard (asks for approval)", "muted"],
  strict: ["🔒 strict", "error"],
};
export type TuiAppOptions = TuiHostOptions & {
  terminal?: Terminal;
  openUrl?: (url: string) => void;
  effortCycleEnabled?: () => boolean;
  onPermissionModeChange?: (mode: PermissionMode) => void;
};

const fit = (line: string, width: number) => truncateToWidth(line, width, "…");
const lines = (render: (width: number) => string[]): Component => ({
  render: (width) => render(width).map((line) => fit(line, width)),
  invalidate: () => {},
});

function contextUsage({ tokens, modelEntry }: Snapshot) {
  const contextWindow = modelEntry?.updateArgs?.context_window;
  if (
    !contextWindow ||
    !tokens ||
    contextWindow <= 0 ||
    tokens <= 0 ||
    !Number.isFinite(contextWindow) ||
    !Number.isFinite(tokens)
  )
    return undefined;
  return { tokens, contextWindow, percent: 100 * (tokens / contextWindow) };
}

export class TuiApp {
  readonly tui: TuiAltScreen;
  readonly editor: ComposerEditor;
  private readonly transcript: Transcript;
  private readonly prefs: ViewPrefs = {
    reasoning: false,
    reminders: false,
    tools: false,
  };
  private readonly dialogs = new Map<string, [key: unknown, HostedDialog]>();
  private readonly notices: Snapshot["notices"][number][] = [];
  private readonly host: DialogHost;
  private slot: HostedDialog;
  private unsubscribe?: () => void;
  private stopShimmer?: () => void;
  private shimmerPhase?: ExecutionPhase;
  private shimmerPosition = { current: SHIMMER_OFFSCREEN };
  private indicator?: WorkingStatusIndicator;
  private animation?: BrailleAnimationKey;
  private streamSeed = 0;
  private hintTimer?: ReturnType<typeof setTimeout>;
  private hintText?: string;
  private modeRequests: { mode: PermissionMode }[] = [];
  private confirmedMode?: PermissionMode;
  private epoch = -1;
  private streamStart = 0;
  private verb = "";
  private running = false;
  private resolveExit?: () => void;
  private readonly exited = new Promise<void>((resolve) => {
    this.resolveExit = resolve;
  });

  constructor(
    private readonly session: TuiSession,
    private readonly options: TuiAppOptions,
  ) {
    const { terminal = new ProcessTerminal(), openUrl = () => {} } = options;
    const render = () => this.tui.requestRender();
    const rows = () => this.tui.terminal.rows;
    const draft = (text: string) => this.draft(text);

    this.tui = new TuiAltScreen(
      terminal,
      process.env.PI_HARDWARE_CURSOR === "1",
      undefined,
      {
        mouse: true,
        openUrl,
        copySelection: async (text) => copyToClipboard(text),
      },
    );
    this.host = { session, render, draft, openUrl, rows, tui: this.tui };
    const search = (query: string) => session.searchFiles(query);
    this.editor = this.slot = new ComposerEditor(this.tui, search);
    this.editor.onPasteError = (message) => this.addNotice(message);
    this.editor.onSubmitText = (text) => void this.submit(text);
    const live = lines(() => {
      const agents = session.snapshot().subagents ?? [];
      const rows = agents.map(
        (agent) => ` ${agent.description} · ${agent.status}`,
      );
      return agents.length
        ? ["", ...rows.map(sanitizeLine).map(theme.dim)]
        : [];
    });
    const welcome = new Container();
    welcome.addChild(new Spacer(1));
    welcome.addChild(lines(() => this.welcomeLines()));
    welcome.addChild(new Spacer(1));
    this.transcript = new Transcript(
      welcome,
      live,
      this.prefs,
      session,
      this.tui,
    );
    const document = new ScrollView(this.transcript, {
      follow: "end",
      primary: true,
    });
    const slot: Component = {
      invalidate: () => this.slot.invalidate(),
      render: (width) => {
        this.slot.setMaxRows?.(this.dockRows());
        return this.slot.render(width);
      },
    };
    const queue = lines(() => this.queueLines());
    const footer = lines((width) => this.footerLines(width));
    const above = lines(() => {
      if (this.slot !== this.editor) return [];
      const panels = this.session.snapshot().statuslinePanels;
      return [...(panels?.above ?? []), ...(panels?.product ?? [])].map(
        sanitizeStatusline,
      );
    });
    const dock = new VStack([
      { component: queue, shrink: 99, minSize: 0, maxSize: 3 },
      { component: above, shrink: 1, minSize: 0 },
      { component: slot, shrink: 0, minSize: 3 },
      { component: footer, shrink: 1, minSize: 0 },
    ]);
    const root = new VStack([
      { component: document, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]);
    this.tui.setLayoutRoot(root);
    this.tui.setFocus(this.editor);
    const setting = () =>
      settingsManager.getSettings().reasoningTabCycleEnabled === true;
    const cycle = options.effortCycleEnabled ?? setting;
    const keyState = () => {
      const state = session.snapshot();
      return {
        dialogActive: this.slot !== this.editor,
        online: state.status === "online",
        offline: state.status === "offline",
        turnActive: isStreaming(state),
        editorEmpty: !this.editor.getText(),
        autocompleteOpen: this.editor.isShowingAutocomplete(),
        queuedRecall: session.queuedInput !== undefined,
        effortCycle: cycle(),
      };
    };
    const recall = async () => {
      const text = await session.recallQueued();
      if (text && !this.editor.getText()) this.draft(text);
    };
    const keys = createKeyRouter(keyState, {
      exit: () => this.exit(),
      armExit: () => this.hint("Press Ctrl+C again to exit", EXIT_ARM_MS),
      clearEditor: () => this.draft(""),
      interrupt: () => void session.interrupt(),
      cyclePermissionMode: () => this.cyclePermissionMode(),
      cycleEffort: () => void session.selectModel(),
      toggleReasoning: () => this.toggle("reasoning"),
      toggleReminders: () => this.toggle("reminders"),
      toggleToolOutput: () => this.toggle("tools"),
      recallQueued: () => void recall(),
      reconnect: () => void session.connect(),
    });
    this.tui.addInputListener(keys);
  }

  private dockRows(): number {
    const { rows } = this.tui.terminal;
    if (rows >= 22) return rows - 6;
    const free = rows - (rows >= 16 ? 6 : 4);
    return Math.max(3, Math.min(free, Math.max(8, Math.floor(rows * 0.6))));
  }

  private name(state: Snapshot): string {
    return sanitizeLine(state.agentName ?? this.options.initialName ?? "");
  }

  private welcomeLines(): string[] {
    const state = this.session.snapshot();
    const { connectionMode: mode, embeddedCloud } = this.options;
    const cloud = embeddedCloud || mode === "cloud";
    const where = mode === "remote" ? "Remote" : cloud ? "Cloud" : "Local";
    const model = sanitizeLine(this.session.modelDisplayName || "…");
    const chat = state.resumedHistory ? "resumed" : "new";
    const info = [
      `${theme.bold("Letta Code")} ${theme.dim(`v${getVersion()}`)}`,
      theme.dim(`${model} · ${where} · ${chat} chat with ${this.name(state)}`),
      theme.faint(KEYS),
    ];
    const logo = LOGO.map(
      (row, at) =>
        ` ${row.replace(/[DF]/g, (cell) => theme.hex(cell === "F" ? "#8C8CF9" : "#7272E5", " "))}  ${info[at - 1] ?? ""}`,
    );
    return this.options.updateNotification
      ? [
          ...logo,
          theme.warning(
            ` Update available: ${sanitizeLine(this.options.updateNotification)}`,
          ),
        ]
      : logo;
  }

  private queueLines(): string[] {
    const rows = queueRows(this.session.snapshot());
    const note = "↑ to edit · enter resumes a paused queue";
    const shown = rows.slice(0, 2).map((row) => ` › ${sanitizeLine(row.text)}`);
    const more = theme.faint(`   ${rows.length} queued · ${note}`);
    return rows.length ? [...shown.map(theme.dim), more] : [];
  }

  private footerLines(width: number): string[] {
    const state = this.session.snapshot();
    this.session.setStatuslineWidth(Math.max(1, width));
    const { device, status, tokens } = state;
    const git = device?.raw?.git_context as { branch?: string } | undefined;
    const effort = sessionDisplayEffort(state);
    const [label, color] = MODES[device?.permissionMode ?? ""] ?? ["", "muted"];
    const model = {
      id: sanitizeLine(this.session.modelDisplayName ?? "…"),
      reasoning: !!effort,
    };
    const adapter: FooterAdapter = {
      sessionManager: {
        getEntryCount: () => 0,
        getEntries: () => [],
        getSessionId: () => state.agentId,
        getLeafId: () => null,
        getCwd: () => sanitizeLine(device?.workingDirectory ?? ""),
        getSessionName: () => this.name(state),
      },
      state: { model, thinkingLevel: effort },
      modelRuntime: { isUsingSubscription: () => false },
      getContextUsage: () => contextUsage(state),
    };
    const notes = [
      theme.fg(color, label),
      tokens ? `${formatCompact(tokens)} tokens` : "",
      state.approvals.length
        ? "Waiting for approval…"
        : (this.hintText ??
          {
            connecting: "Connecting…",
            offline: "Disconnected · r to reconnect",
            online: "",
          }[status]),
    ].filter(Boolean);
    const provider = {
      onBranchChange: () => () => {},
      getGitBranch: () => sanitizeLine(git?.branch ?? ""),
      getAvailableProviderCount: () => 1,
      getExtensionStatuses: () => new Map([["letta", notes.join(" · ")]]),
    };
    const footer = new FooterComponent(adapter as FooterSession, provider);
    footer.setAutoCompactEnabled(false);
    const rendered = footer.render(width);
    const panels =
      this.slot === this.editor ? state.statuslinePanels : undefined;
    if (panels?.primary.length)
      rendered.splice(1, 1, ...panels.primary.map(sanitizeStatusline));
    if (panels?.below.length)
      rendered.push(...panels.below.map(sanitizeStatusline));
    return rendered;
  }

  private cyclePermissionMode(): void {
    const current =
      this.modeRequests.at(-1)?.mode ??
      this.session.snapshot().device?.permissionMode;
    if (!current) return;
    const next = nextPermissionMode(current);
    const request = { mode: next };
    this.modeRequests.push(request);
    this.options.onPermissionModeChange?.(next);
    void this.session.setPermissionMode(next).then((applied) => {
      if (!applied)
        this.modeRequests = this.modeRequests.filter(
          (sent) => sent !== request,
        );
    });
  }

  private toggle(key: keyof ViewPrefs): void {
    this.prefs[key] = !this.prefs[key];
    this.transcript.reset();
    this.sync();
  }

  private draft(text: string): void {
    this.editor.setText(text);
    this.tui.requestRender();
  }

  addNotice(text: string): void {
    this.notices.push({
      id: crypto.randomUUID(),
      index: this.session.snapshot().committed,
      level: "warning",
      text,
    });
    this.sync();
  }

  hint(text: string, durationMs = 3000): void {
    clearTimeout(this.hintTimer);
    this.hintText = text;
    this.tui.requestRender();
    this.hintTimer = setTimeout(() => {
      this.hintText = undefined;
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
    this.session.setStatuslineWidth();
    this.stopShimmer?.();
    this.stopShimmer = undefined;
    this.shimmerPhase = undefined;
    this.indicator?.dispose();
    clearTimeout(this.hintTimer);
    this.indicator = undefined;
    this.animation = undefined;
    this.editor.setWorkingStatusIndicator(undefined);
    for (const [, dialog] of this.dialogs.values()) dialog.dispose?.();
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
      const paused = queueRows(state).some((row) => row.paused);
      intent = submissionIntent(raw, paused);
    } catch (error) {
      return this.hint(error instanceof Error ? error.message : String(error));
    }
    if (intent.type === "none") return;
    if (intent.type === "exit") return this.exit();
    const openingPicker =
      intent.type === "send" && targetPickerKind(intent.text);
    if (
      state.status !== "online" &&
      !(state.status === "connecting" && openingPicker)
    )
      return this.hint("Not connected. Your draft is kept.");
    if (intent.type !== "send") return this.session.send("/queue resume");
    const unknown = unsupportedCommand(intent.text, state.device?.raw);
    if (unknown) return this.hint(`/${unknown} is not available here`);
    if (!/^\/secret\s+set\s/i.test(intent.text))
      this.editor.addToHistory(raw.trim());
    this.draft("");
    await this.session.send(intent.text, intent.content);
    const after = this.session.snapshot();
    if (after.exitMessage) return this.exit();
    const failed = after.error !== undefined && after.error !== state.error;
    if (
      ((after.status !== "online" && !intent.text.startsWith("/")) || failed) &&
      !this.editor.getText()
    )
      this.draft(raw);
  }

  private activeDialog(state: Snapshot): HostedDialog | undefined {
    let active: HostedDialog | undefined;
    for (const [name, keyOf, make] of DIALOGS) {
      const key = keyOf(state);
      const cached = this.dialogs.get(name);
      if (cached && cached[0] !== key) {
        cached[1].dispose?.();
        this.dialogs.delete(name);
      }
      if (key === undefined) continue;
      if (name === "picker" && !cached && state.status !== "online") continue;
      if (!this.dialogs.has(name))
        this.dialogs.set(name, [key, make(this.host, state)]);
      active ??= this.dialogs.get(name)?.[1];
    }
    active?.update?.(state);
    return active;
  }

  private sync(): void {
    const state = this.session.snapshot();
    if (state.epoch !== this.epoch && this.epoch !== -1) {
      this.transcript.reset();
      this.tui.resetTextSelection();
    }
    const confirmed = state.device?.permissionMode;
    if (state.status !== "online") this.modeRequests = [];
    else if (confirmed !== this.confirmedMode) {
      const match = this.modeRequests.findIndex(
        (request) => request.mode === confirmed,
      );
      this.modeRequests = match < 0 ? [] : this.modeRequests.slice(match + 1);
    }
    this.confirmedMode = confirmed;
    this.epoch = state.epoch;
    this.transcript.sync(
      this.notices.length
        ? { ...state, notices: [...state.notices, ...this.notices] }
        : state,
    );
    this.editor.setCommands(sessionCommands(state.device?.raw));
    const busy = state.turnActive && state.activity !== "Interrupted";
    if (!busy) this.streamStart = 0;
    else if (!this.streamStart) {
      this.streamStart = Date.now();
      this.streamSeed++;
      this.verb = getRandomThinkingVerb();
    }
    const mode = state.device?.permissionMode ?? "standard";
    const high = /high|max/.test(sessionDisplayEffort(state) ?? "");
    const effort = high ? "accent" : "faint";
    const border = mode === "standard" ? effort : "accent";
    this.editor.borderColor = (text) => theme.fg(border, text);
    const target = this.activeDialog(state) ?? this.editor;
    if (this.slot !== target) this.tui.setFocus(target);
    this.slot = target;
    const tier = contextTierFromRatio(
      (contextUsage(state)?.percent ?? 0) / 100,
    );
    const animation =
      this.running && busy && !state.approvals.length
        ? resolveAnimationKey(undefined, tier, this.streamSeed)
        : undefined;
    const phase = animation
      ? (state.executionPhase ?? "requesting")
      : undefined;
    if (animation !== this.animation) {
      this.indicator?.dispose();
      this.animation = animation;
      const frames = animation && BRAILLE_ANIMATIONS[animation];
      this.indicator = frames
        ? new WorkingStatusIndicator(
            this.tui,
            "",
            {
              frames: frames.frames.map(theme.accent),
              intervalMs: frames.intervalMs,
            },
            (text) => text,
          )
        : undefined;
      this.editor.setWorkingStatusIndicator(this.indicator);
    }
    if (phase !== this.shimmerPhase) {
      this.stopShimmer?.();
      this.stopShimmer = undefined;
      if (!phase || !this.shimmerPhase)
        this.shimmerPosition.current = SHIMMER_OFFSCREEN;
      this.shimmerPhase = phase;
      if (this.indicator && phase) {
        const visual = getPhaseVisual(phase);
        const name = this.name(state);
        const length = name.length + (name ? 1 : 0) + this.verb.length + 1;
        this.stopShimmer = startShimmer(
          visual,
          length,
          this.shimmerPosition,
          ({ offset, baseColor }) => {
            const status = formatShimmer(
              name,
              this.verb,
              offset,
              baseColor,
              visual.shimmerColor,
              theme.color,
            );
            const seconds = Math.floor((Date.now() - this.streamStart) / 1000);
            const hint =
              this.session.snapshot().activity === "Interrupt requested"
                ? "interrupting…"
                : `esc to interrupt · ${seconds}s`;
            this.indicator?.setMessage(status + theme.dim(` (${hint})`));
          },
        );
      }
    }
    if (this.running) this.tui.requestRender();
  }
}
