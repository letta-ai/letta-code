import { format } from "node:util";
import {
  type Component,
  Container,
  Editor,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  VStack,
} from "@earendil-works/pi-tui";
import type { TerminalSession } from "@/cli/app/terminal-session";
import { copyToClipboard } from "@/cli/helpers/clipboard";
import type { PermissionMode } from "@/permissions/mode";
import { debugLogFile } from "@/utils/debug";
import { sessionAutocomplete } from "./completions";
import { dialogIdentity, openDialog } from "./dialog";
import { selectTheme } from "./menu";
import { safeText, updateTranscript } from "./transcript";

export function dockHeight(rows: number) {
  return Math.max(2, Math.min(14, Math.floor(rows / 2)));
}
export async function runScreen(
  store: TerminalSession,
  notice?: string,
  terminal: import("@earendil-works/pi-tui").Terminal = new ProcessTerminal(),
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
  const dock: Component = {
    invalidate: () => focused.invalidate(),
    render: (width) => {
      const lines = focused.render(width);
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
  let detail = "";
  const mount = (component: Component) => {
    focused = component;
    ui.setFocus(component);
    ui.requestRender();
  };
  const refresh = () => {
    const state = store.snapshot();
    updateTranscript(doc, state);
    if (detail) doc.addChild(new Text(safeText(detail), 1, 0));
    status.setText(
      safeText(
        [
          state.agentName ?? "Letta Code",
          store.modelDisplayName ?? state.model,
          state.device?.permissionMode,
          state.queue.length
            ? String(state.queue.length) + " queued"
            : undefined,
          state.activity ?? state.status,
          notice,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    );
    const current = dialogIdentity(state);
    if (current !== identity) {
      identity = current;
      detail = "";
      updateTranscript(doc, state);
      dialog.abort();
      dialog = new AbortController();
      if (!current) mount(editor);
      else
        openDialog(
          store,
          mount,
          dialog.signal,
          () => ui.requestRender(),
          (text) => {
            detail = text;
            updateTranscript(doc, store.snapshot());
            if (text) doc.addChild(new Text(safeText(text), 1, 0));
            ui.requestRender();
          },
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
    if (value.trim() === "/exit") {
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
      if (matchesKey(data, "shift+tab")) {
        const modes: PermissionMode[] = [
          "unrestricted",
          "acceptEdits",
          "standard",
        ];
        const current = store.snapshot().device?.permissionMode ?? "standard";
        void store.setPermissionMode(
          modes[(modes.indexOf(current) + 1) % modes.length] ?? "standard",
        );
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
    remove();
    unsubscribe();
    ui.stop({ preserveScreen: true });
    globalThis.console = savedConsole;
  }
}
