import type { TerminalSession } from "@/cli/app/terminal-session";

export type TuiSession = Pick<
  TerminalSession,
  | "snapshot"
  | "subscribe"
  | "connect"
  | "close"
  | "send"
  | "decide"
  | "answer"
  | "interrupt"
  | "selectModel"
  | "select"
  | "closePicker"
  | "closeHelp"
  | "closeLogin"
  | "closeSkills"
  | "closeMemory"
  | "toggleSkill"
  | "refreshModelPicker"
  | "listAgents"
  | "listAgentCollection"
  | "createPickerAgent"
  | "deletePickerAgent"
  | "unpinPickerAgent"
  | "conversations"
  | "conversationId"
  | "modelDisplayName"
  | "queuedInput"
  | "recallQueued"
  | "searchFiles"
  | "setPermissionMode"
  | "rowLifecycle"
  | "approvedArguments"
>;

export type ConnectionMode = "embedded" | "remote" | "cloud";

export type TuiHostOptions = {
  connectionMode: ConnectionMode;
  embeddedCloud?: boolean;
  initialName?: string;
  updateNotification?: string | null;
  canLogin?: boolean;
};
