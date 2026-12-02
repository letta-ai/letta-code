import type { TerminalSession } from "@/cli/app/terminal-session";

export type TuiSession = Omit<TerminalSession, "receiveRuntimeEvent">;

export type TuiHostOptions = {
  connectionMode: "embedded" | "remote" | "cloud";
  embeddedCloud?: boolean;
  initialName?: string;
  updateNotification?: string | null;
};
