import type { TUI } from "@earendil-works/pi-tui";
import type { TerminalSession } from "@/cli/app/terminal-session";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import type { Dialog } from "@/tui/picker";

export type TuiSession = Omit<TerminalSession, "receiveRuntimeEvent">;

export type DialogHost = {
  session: TuiSession;
  tui: TUI;
  render: () => void;
  draft: (text: string) => void;
  openUrl: (url: string) => void;
  rows: () => number;
};

export type HostedDialog = Dialog & { update?(state: Snapshot): void };

export type TuiHostOptions = {
  connectionMode: "embedded" | "remote" | "cloud";
  embeddedCloud?: boolean;
  initialName?: string;
  updateNotification?: string | null;
};
