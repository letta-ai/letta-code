import { format } from "node:util";
import {
  type Component,
  Container,
  Editor,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  type OverlayHandle,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  truncateToWidth,
  VStack,
} from "@earendil-works/pi-tui";
import { sessionDisplayEffort } from "@/cli/app/session-model-selection";
import type { TerminalSession } from "@/cli/app/terminal-session";
import { copyToClipboard } from "@/cli/helpers/clipboard";
import type { PermissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import type { DiffPreview } from "@/types/protocol_v2";
import { debugLogFile } from "@/utils/debug";
import { isRecord } from "@/utils/type-guards";
import { sessionAutocomplete } from "./completions";
import { dialogIdentity, openDialog } from "./dialog";
import { selectTheme } from "./menu";
import { accent, muted, safeText } from "./style";
import { updateTranscript } from "./transcript";

export function dockHeight(rows: number) {
  return Math.max(2, Math.min(14, Math.floor(rows / 2)));
}
export async function runScreen(
  store: TerminalSession,
  notice?: string,
  terminal: import("@earendil-works/pi-tui").Terminal = new ProcessTerminal(),
  mode = "Embedded",
) {
  const ui = new TuiAltScreen(terminal, true, undefined, {
    copySelection: async (text) => copyToClipboard(text),
  });
  const doc = new Container();
  const viewport = new ScrollView(doc, { primary: true, follow: "end" });
  const editor = new Editor(ui, {
    borderColor: selectTheme.selectedPrefix,
    selectList: selectTheme,
  });
  editor.setAutocompleteProvider(sessionAutocomplete(store));
  const status = new Text("", 1, 0);
  const root = new VStack();
  let focused: Component = editor;
  let overlay: OverlayHandle | undefined;
  let showThinking = false,
    showReminders = false,
    lastEscape = 0;
  const diffs = new Map<string, readonly DiffPreview[]>();
  let epoch = -1;
  let enteredPlan = false;
  let skippedPlan = false;
  let changingMode = false;
  const dock: Component = {
    invalidate: () => editor.invalidate(),
    render: (width) => {
      const state = store.snapshot();
      const queue = state.queue.slice(-2).map((entry) => {
        const text =
          typeof entry.content === "string"
            ? entry.content
            : Array.isArray(entry.content)
              ? entry.content
                  .map((p) =>
                    isRecord(p) && typeof p.text === "string"
                      ? p.text
                      : "[attachment]",
                  )
                  .join("")
              : "[attachment]";
        return truncateToWidth(
          muted("Queued · ↑ recall  ") + safeText(text).replaceAll("\n", " "),
          width,
        );
      });
      const lines = [...queue, ...editor.render(width)];
      return lines.slice(-dockHeight(terminal.rows));
    },
  };
  root.addChild(viewport, { basis: 0, grow: 1, minSize: 1 });
  root.addChild(dock);
  root.addChild(status, { maxSize: 1 });
  ui.setLayoutRoot(root);
  ui.setFocus(editor);
  const lifetime = new AbortController();
  let dialog = new AbortController();
  let identity: unknown;

  const mount = (component: Component) => {
    focused = component;
    overlay?.hide();
    overlay = undefined;
    if (component === editor) ui.setFocus(editor);
    else
      overlay = ui.showOverlay(component, {
        width: "90%",
        maxHeight: "100%",
        anchor: "center",
      });
    ui.requestRender();
  };
  const refresh = () => {
    const state = store.snapshot();
    if (epoch !== state.epoch) {
      diffs.clear();
      epoch = state.epoch;
    }
    for (const a of state.approvals)
      if (a.context?.toolCallId && a.context.diffs)
        diffs.set(a.context.toolCallId, a.context.diffs as DiffPreview[]);
    updateTranscript(doc, state, {
      thinking: showThinking,
      reminders: showReminders,
      mode,
      model: store.modelDisplayName,
      durations: store.rowLifecycle.durations,
      diffs,
    });
    status.setText(
      [
        accent(
          safeText(
            enteredPlan ? "plan" : (state.device?.permissionMode ?? "standard"),
          ),
        ),
        safeText(
          [store.modelDisplayName ?? state.model, sessionDisplayEffort(state)]
            .filter(Boolean)
            .join(" · "),
        ),
        safeText(state.activity ?? state.status),
        notice && safeText(notice),
      ]
        .filter(Boolean)
        .join("  │  "),
    );
    const current = dialogIdentity(state);
    if (current !== identity) {
      identity = current;

      dialog.abort();
      dialog = new AbortController();
      if (!current) mount(editor);
      else
        openDialog(
          store,
          mount,
          dialog.signal,
          () => ui.requestRender(),
          () => terminal.rows,
        );
    }
    ui.requestRender();
  };
  let submitted = "";
  editor.onSubmit = () => {
    const value = submitted;
    if (!value.trim()) {
      if (store.snapshot().pausedQueueIds?.length)
        void store.send("/queue resume");
      return;
    }
    if (value.trimEnd() === "/exit") {
      lifetime.abort();
      return;
    }
    if (store.snapshot().status !== "online") {
      editor.setText(value);
      return;
    }
    editor.addToHistory(value);
    void store.send(value).then((ok) => {
      if (ok === false && !lifetime.signal.aborted) {
        editor.setText(value + editor.getExpandedText());
        ui.requestRender();
      }
    });
  };
  const remove = ui.addInputListener((data) => {
    if (
      isKeyRelease(data) ||
      (isKeyRepeat(data) &&
        (focused !== editor ||
          matchesKey(data, "enter") ||
          matchesKey(data, "shift+tab")))
    )
      return { consume: true };
    if (matchesKey(data, "ctrl+c")) {
      if (!isKeyRepeat(data)) {
        if (focused !== editor) focused.handleInput?.("\x1b");
        else if (store.snapshot().turnActive) void store.interrupt();
        else lifetime.abort();
      }
      return { consume: true };
    }
    if (focused === editor) {
      if (matchesKey(data, "ctrl+t") || matchesKey(data, "ctrl+r")) {
        if (!isKeyRepeat(data)) {
          if (matchesKey(data, "ctrl+t")) showThinking = !showThinking;
          else showReminders = !showReminders;
          refresh();
        }
        return { consume: true };
      }
      if (
        data === "r" &&
        !editor.getText() &&
        store.snapshot().status === "offline"
      ) {
        void store.connect();
        return { consume: true };
      }
      if (
        matchesKey(data, "tab") &&
        !editor.isShowingAutocomplete() &&
        settingsManager.getSettings().reasoningTabCycleEnabled
      ) {
        void store.selectModel();
        return { consume: true };
      }
      if (matchesKey(data, "escape") && !editor.isShowingAutocomplete()) {
        const now = Date.now();
        if (now - lastEscape < 500) {
          editor.setText("");
          lastEscape = 0;
          ui.requestRender();
          return { consume: true };
        }
        lastEscape = now;
      } else lastEscape = 0;
      if (matchesKey(data, "shift+tab")) {
        const modes: (PermissionMode | "plan")[] = [
          "unrestricted",
          "acceptEdits",
          "standard",
          "plan",
        ];
        const current = store.snapshot().device?.permissionMode ?? "standard";
        const next =
          modes[
            (modes.indexOf(enteredPlan || skippedPlan ? "plan" : current) + 1) %
              modes.length
          ] ?? "standard";
        const commands = store.snapshot().device?.raw?.mod_commands;
        const plan =
          Array.isArray(commands) &&
          commands.some((c) => isRecord(c) && c.id === "plan");
        if (changingMode || isKeyRepeat(data)) return { consume: true };
        if (next === "plan" && !plan) {
          skippedPlan = true;
          ui.flash(
            "Plan mode unavailable on this server. Shift+Tab again for unrestricted.",
          );
          return { consume: true };
        }
        changingMode = true;
        skippedPlan = false;
        void (async () => {
          if (next === "plan") {
            enteredPlan = (await store.send("/plan")) !== false;
          } else {
            if (enteredPlan && (await store.send("/plan")) === false) return;
            enteredPlan = false;
            await store.setPermissionMode(next);
          }
          refresh();
        })().finally(() => {
          changingMode = false;
        });
        return { consume: true };
      }
      if (matchesKey(data, "up") && !editor.getText() && store.queuedInput) {
        void store.recallQueued().then((value) => {
          if (value) editor.setText(value + editor.getText());
          ui.requestRender();
        });
        return { consume: true };
      }
      submitted = editor.getExpandedText();
      if (matchesKey(data, "escape") && store.snapshot().turnActive) {
        void store.interrupt();
        return { consume: true };
      }
    }
    return undefined;
  });
  const unsubscribe = store.subscribe(refresh);
  const savedConsole = globalThis.console;
  const sink = Object.create(savedConsole);
  for (const level of ["log", "info", "warn", "error", "debug", "trace"])
    sink[level] = (...args: unknown[]) =>
      debugLogFile.appendLine(format(...args));
  try {
    globalThis.console = sink;
    ui.start();
    refresh();
    void store.connect();
    await new Promise<void>((resolve) =>
      lifetime.signal.addEventListener("abort", () => resolve(), {
        once: true,
      }),
    );
  } finally {
    dialog.abort();
    overlay?.hide();
    remove();
    unsubscribe();
    ui.stop({ preserveScreen: true });
    globalThis.console = savedConsole;
  }
}
