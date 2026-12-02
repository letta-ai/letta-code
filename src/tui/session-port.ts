import type { TerminalSession } from "@/cli/app/terminal-session";

export type TuiSession = Omit<TerminalSession, "receiveRuntimeEvent">;

export type ConnectionMode = "embedded" | "remote" | "cloud";

export type TuiHostOptions = {
  connectionMode: ConnectionMode;
  embeddedCloud?: boolean;
  updateNotification?: string | null;
};
