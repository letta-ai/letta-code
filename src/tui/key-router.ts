import {
  isKeyRelease,
  matchesKey,
  type TuiInputListener,
} from "@earendil-works/pi-tui";

export const EXIT_ARM_MS = 1000;

export type KeyRouterState = {
  dialogActive: boolean;
  online: boolean;
  offline: boolean;
  turnActive: boolean;
  editorEmpty: boolean;
  autocompleteOpen: boolean;
  queuedRecall: boolean;
  effortCycle: boolean;
};

export type KeyRouterActions = {
  exit(): void;
  armExit(): void;
  clearEditor(): void;
  interrupt(): void;
  cyclePermissionMode(): void;
  cycleEffort(): void;
  toggleReasoning(): void;
  toggleReminders(): void;
  toggleToolOutput(): void;
  recallQueued(): void;
  reconnect(): void;
};

const CONSUME = { consume: true } as const;

export function createKeyRouter(
  state: () => KeyRouterState,
  actions: KeyRouterActions,
  now: () => number = Date.now,
): TuiInputListener {
  let armedAt = Number.NEGATIVE_INFINITY;
  return (data) => {
    if (isKeyRelease(data)) return undefined;
    if (data.includes("\x1b[200~") || data.startsWith("\x1b[<"))
      return undefined;
    const current = state();
    if (current.dialogActive) return undefined;
    if (matchesKey(data, "ctrl+c")) {
      if (!current.online) actions.exit();
      else if (!current.editorEmpty) actions.clearEditor();
      else if (now() - armedAt <= EXIT_ARM_MS) actions.exit();
      else {
        armedAt = now();
        actions.armExit();
      }
      return CONSUME;
    }
    armedAt = Number.NEGATIVE_INFINITY;
    if (matchesKey(data, "ctrl+d") && current.editorEmpty) {
      actions.exit();
      return CONSUME;
    }
    if (matchesKey(data, "escape")) {
      if (current.autocompleteOpen || !current.turnActive) return undefined;
      actions.interrupt();
      return CONSUME;
    }
    if (matchesKey(data, "shift+tab")) {
      actions.cyclePermissionMode();
      return CONSUME;
    }
    if (
      matchesKey(data, "tab") &&
      current.editorEmpty &&
      current.effortCycle &&
      !current.autocompleteOpen
    ) {
      actions.cycleEffort();
      return CONSUME;
    }
    if (matchesKey(data, "ctrl+t")) {
      actions.toggleReasoning();
      return CONSUME;
    }
    if (matchesKey(data, "ctrl+r")) {
      actions.toggleReminders();
      return CONSUME;
    }
    if (matchesKey(data, "ctrl+o")) {
      actions.toggleToolOutput();
      return CONSUME;
    }
    if (
      matchesKey(data, "up") &&
      current.editorEmpty &&
      current.queuedRecall &&
      !current.autocompleteOpen
    ) {
      actions.recallQueued();
      return CONSUME;
    }
    if (current.offline && current.editorEmpty && data === "r") {
      actions.reconnect();
      return CONSUME;
    }
    return undefined;
  };
}
