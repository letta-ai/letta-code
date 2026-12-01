import { hostname } from "node:os";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { completeLettaLogin } from "@/auth/complete-letta-login";
import { pollForToken, requestDeviceCode } from "@/auth/oauth";
import { settingsManager } from "@/settings-manager";
import { DialogFrame } from "@/tui/dialog-frame";
import { sanitizeLine } from "@/tui/sanitize";
import { theme } from "@/tui/theme";

export type LoginFlow = {
  requestDeviceCode: typeof requestDeviceCode;
  pollForToken: typeof pollForToken;
  complete: (tokens: Awaited<ReturnType<typeof pollForToken>>) => Promise<void>;
  openUrl: (url: string) => void;
  deviceId: () => string;
  hasEnvKey: () => boolean;
};

export function defaultLoginFlow(openUrl: (url: string) => void): LoginFlow {
  return {
    requestDeviceCode,
    pollForToken,
    complete: (tokens) =>
      completeLettaLogin(tokens, { activateCloudBackend: false }),
    openUrl,
    deviceId: () => settingsManager.getOrCreateDeviceId(),
    hasEnvKey: () => Boolean(process.env.LETTA_API_KEY),
  };
}

type Phase =
  | { step: "requesting" }
  | { step: "waiting"; code: string; url: string }
  | { step: "done" }
  | { step: "error"; message: string };

export class LoginDialog extends DialogFrame {
  private phase: Phase = { step: "requesting" };
  private readonly abort = new AbortController();
  private closed = false;

  constructor(
    private readonly flow: LoginFlow,
    private readonly onClose: () => void,
    private readonly requestRender: () => void,
  ) {
    super();
    void this.run();
  }

  dispose(): void {
    this.closed = true;
    this.abort.abort();
  }

  private set(phase: Phase): void {
    if (this.closed) return;
    this.phase = phase;
    this.requestRender();
  }

  private async run(): Promise<void> {
    if (this.flow.hasEnvKey()) {
      this.set({
        step: "error",
        message:
          "LETTA_API_KEY is set in your environment, so OAuth login cannot replace the credential Letta Code is using. Unset LETTA_API_KEY and try again.",
      });
      return;
    }
    try {
      const device = await this.flow.requestDeviceCode();
      if (this.closed) return;
      this.set({
        step: "waiting",
        code: device.user_code,
        url: device.verification_uri_complete,
      });
      try {
        this.flow.openUrl(device.verification_uri_complete);
      } catch {}
      const tokens = await this.flow.pollForToken(
        device.device_code,
        device.interval,
        device.expires_in,
        this.flow.deviceId(),
        hostname(),
        this.abort.signal,
      );
      if (this.closed) return;
      await this.flow.complete(tokens);
      this.set({ step: "done" });
      setTimeout(() => {
        if (!this.closed) this.onClose();
      }, 500);
    } catch (error) {
      if (this.closed || this.abort.signal.aborted) return;
      this.set({
        step: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.dispose();
      this.onClose();
    }
  }

  protected title(): string {
    return "Sign in with Letta";
  }

  protected headerLines(): string[] {
    return [];
  }

  protected bodyLines(width: number, room: number): string[] {
    const phase = this.phase;
    const lines =
      phase.step === "requesting"
        ? ["Requesting authorization code..."]
        : phase.step === "waiting"
          ? [
              `Your authorization code: ${theme.warning(theme.bold(sanitizeLine(phase.code)))}`,
              `If browser didn't open, visit: ${sanitizeLine(phase.url)}`,
              theme.dim("Waiting for you to authorize in the browser..."),
            ]
          : phase.step === "done"
            ? [
                theme.success("✓ Login complete!"),
                theme.dim("Signed in with Letta. Switch agents with /agents."),
              ]
            : [theme.error(`✗ Error: ${sanitizeLine(phase.message)}`)];
    return this.scrollWindow(
      lines.flatMap((line) => wrapTextWithAnsi(line, Math.max(8, width))),
      room,
    );
  }

  protected footerLines(): string[] {
    return [theme.faint("Esc to cancel")];
  }
}
