import {
  isKeyRelease,
  type KeyId,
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

export type KeyRouterActions = Record<
  | "exit"
  | "armExit"
  | "clearEditor"
  | "interrupt"
  | "cyclePermissionMode"
  | "cycleEffort"
  | "toggleReasoning"
  | "toggleReminders"
  | "toggleToolOutput"
  | "recallQueued"
  | "reconnect",
  () => void
>;

export function createKeyRouter(
  state: () => KeyRouterState,
  actions: KeyRouterActions,
  now: () => number = Date.now,
): TuiInputListener {
  let armedAt = Number.NEGATIVE_INFINITY;
  return (data) => {
    const passthrough = data.includes("\x1b[200~") || data.startsWith("\x1b[<");
    if (isKeyRelease(data) || passthrough) return undefined;
    const current = state();
    if (current.dialogActive) return undefined;
    const key = (id: KeyId) => matchesKey(data, id);
    const idle = current.editorEmpty && !current.autocompleteOpen;
    let action: keyof KeyRouterActions | undefined;
    if (key("ctrl+c")) {
      if (!current.online) action = "exit";
      else if (!current.editorEmpty) action = "clearEditor";
      else action = now() - armedAt <= EXIT_ARM_MS ? "exit" : "armExit";
      if (action === "armExit") armedAt = now();
      actions[action]();
      return { consume: true };
    }
    armedAt = Number.NEGATIVE_INFINITY;
    if (key("ctrl+d") && current.editorEmpty) action = "exit";
    else if (key("escape")) {
      if (!current.autocompleteOpen && current.turnActive) action = "interrupt";
    } else if (key("shift+tab")) action = "cyclePermissionMode";
    else if (key("tab") && idle && current.effortCycle) action = "cycleEffort";
    else if (key("ctrl+t")) action = "toggleReasoning";
    else if (key("ctrl+r")) action = "toggleReminders";
    else if (key("ctrl+o")) action = "toggleToolOutput";
    else if (key("up") && idle && current.queuedRecall) action = "recallQueued";
    else if (data === "r" && current.offline && current.editorEmpty)
      action = "reconnect";
    if (!action) return undefined;
    actions[action]();
    return { consume: true };
  };
}
