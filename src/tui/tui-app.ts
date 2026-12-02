import { homedir } from "node:os";
import {
  type Component,
  ProcessTerminal,
  ScrollView,
  type Terminal,
  TuiAltScreen,
  truncateToWidth,
  VStack,
} from "@earendil-works/pi-tui";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import { sessionCommands } from "@/cli/app/terminal-commands";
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
import { getRandomThinkingVerb } from "@/cli/helpers/thinking-messages";
import type { PermissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import { ComposerEditor } from "@/tui/composer";
import { DIALOGS, type DialogHost, type HostedDialog } from "@/tui/dialogs";
import { createKeyRouter, EXIT_ARM_MS } from "@/tui/key-router";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiHostOptions, TuiSession } from "@/tui/session-port";
import { justify, type ThemeColor, theme } from "@/tui/theme";
import { Transcript, type ViewPrefs } from "@/tui/transcript";
import { getVersion } from "@/version";

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const LOGO = ["▗▄▄▄▖", "▐ ■ ▌", "▝▀▀▀▘"];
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

export class TuiApp {
  readonly tui: TuiAltScreen;
  readonly editor: ComposerEditor;
  private readonly transcript: Transcript;
  private readonly bars = [
    lines(() => this.queueLines()),
    lines(() => this.statusLines()),
    lines((width) => this.footerLines(width)),
  ] as const;
  private readonly prefs: ViewPrefs = {
    reasoning: false,
    reminders: false,
    tools: false,
  };
  private readonly dialogs = new Map<string, [key: unknown, HostedDialog]>();
  private readonly notices: string[] = [];
  private readonly host: DialogHost;
  private slot: HostedDialog;
  private unsubscribe?: () => void;
  private spinner?: ReturnType<typeof setInterval>;
  private hintTimer?: ReturnType<typeof setTimeout>;
  private hintText?: string;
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
    this.host = { session, render, draft, openUrl, rows };
    this.tui = new TuiAltScreen(terminal, false, undefined, {
      mouse: true,
      openUrl,
      copySelection: async (text) => copyToClipboard(text),
    });
    if (options.updateNotification)
      this.notices.push(`Update available: ${options.updateNotification}`);
    const search = (query: string) => session.searchFiles(query);
    this.editor = this.slot = new ComposerEditor(this.tui, search);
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
    const welcome = lines(() => this.welcomeLines());
    this.transcript = new Transcript(welcome, live, this.prefs, session);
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
    const [queue, status, footer] = this.bars;
    const dock = new VStack([
      { component: queue, shrink: 99, minSize: 0, maxSize: 3 },
      { component: status, shrink: 99, minSize: 0 },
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
    const logo = LOGO.map((row, at) => ` ${theme.accent(row)}  ${info[at]}`);
    return [
      "",
      ...logo,
      ...this.notices.map((text) => theme.warning(` ${text}`)),
    ];
  }

  private queueLines(): string[] {
    const rows = queueRows(this.session.snapshot());
    const note = "↑ to edit · enter resumes a paused queue";
    const shown = rows.slice(0, 2).map((row) => ` › ${sanitizeLine(row.text)}`);
    const more = theme.faint(`   ${rows.length} queued · ${note}`);
    return rows.length ? [...shown.map(theme.dim), more] : [];
  }

  private statusLines(): string[] {
    const state = this.session.snapshot();
    const stopping = state.activity === "Interrupt requested";
    if (!state.turnActive || state.activity === "Interrupted") return [];
    const seconds = Math.floor((Date.now() - this.streamStart) / 1000);
    const detail = stopping
      ? "interrupting…"
      : `esc to interrupt · ${seconds}s`;
    const frame = SPINNER[Math.floor(Date.now() / 100) % SPINNER.length];
    const label = theme.accent(`${frame} ${this.name(state)} ${this.verb}`);
    return [` ${label} ${theme.faint(`(${detail})`)}`];
  }

  private footerLines(width: number): string[] {
    const state = this.session.snapshot();
    const { device, status, tokens } = state;
    const room = Math.max(1, width - 2);
    const git = device?.raw?.git_context as { branch?: string } | undefined;
    const cwd = (device?.workingDirectory ?? "").replace(homedir(), "~");
    const where = sanitizeLine(git?.branch ? `${cwd} (${git.branch})` : cwd);
    const [label, color] = MODES[device?.permissionMode ?? ""] ?? ["", "muted"];
    const effort = sessionDisplayEffort(state);
    const tag = effort && effort !== "none" ? ` (${effort})` : "";
    const model = sanitizeLine(this.session.modelDisplayName ?? "");
    const agent = theme.accent(fit(this.name(state), Math.max(6, width >> 2)));
    const right = `${agent}${theme.dim(model && ` · ${model}${tag}`)}`;
    const notes = {
      connecting: theme.dim("Connecting…"),
      offline: theme.warning("Disconnected · r to reconnect"),
      online: theme.dim(tokens ? `${formatCompact(tokens)} tokens` : ""),
    };
    const left = this.hintText ? theme.dim(this.hintText) : notes[status];
    const top = justify(theme.dim(where), theme.fg(color, label), room);
    return [top, justify(left, right, room)].map((line) => ` ${line}`);
  }

  private cyclePermissionMode(): void {
    const current = this.session.snapshot().device?.permissionMode;
    if (!current) return;
    const next = nextPermissionMode(current);
    this.options.onPermissionModeChange?.(next);
    void this.session.setPermissionMode(next);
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
    this.notices.push(sanitizeLine(text));
    this.tui.requestRender();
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
    clearInterval(this.spinner);
    clearTimeout(this.hintTimer);
    this.spinner = undefined;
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
    if (state.status !== "online")
      return this.hint("Not connected. Your draft is kept.");
    if (intent.type !== "send") return this.session.send("/queue resume");
    const unknown = unsupportedCommand(intent.text, state.device?.raw);
    if (unknown) return this.hint(`/${unknown} is not available here`);
    this.editor.addToHistory(raw.trim());
    this.draft("");
    await this.session.send(intent.text, intent.content);
    const after = this.session.snapshot();
    const failed = after.error !== undefined && after.error !== state.error;
    if ((after.status !== "online" || failed) && !this.editor.getText())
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
    this.epoch = state.epoch;
    this.transcript.sync(state);
    this.editor.setCommands(sessionCommands(state.device?.raw));
    const busy = state.turnActive && state.activity !== "Interrupted";
    if (!busy) this.streamStart = 0;
    else if (!this.streamStart) {
      this.streamStart = Date.now();
      this.verb = getRandomThinkingVerb();
    }
    const mode = state.device?.permissionMode ?? "standard";
    const high = /high|max/.test(sessionDisplayEffort(state) ?? "");
    const effort = high ? "accent" : "faint";
    const border = mode === "standard" ? effort : (MODES[mode]?.[1] ?? effort);
    this.editor.borderColor = (text) => theme.fg(border, text);
    const target = this.activeDialog(state) ?? this.editor;
    if (this.slot !== target) this.tui.setFocus(target);
    this.slot = target;
    const animate = this.running && busy;
    if (animate && !this.spinner)
      this.spinner = setInterval(() => this.tui.requestRender(), 100);
    else if (!animate) clearInterval(this.spinner);
    if (!animate) this.spinner = undefined;
    if (this.running) this.tui.requestRender();
  }
}
