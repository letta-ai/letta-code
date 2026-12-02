import { hostname } from "node:os";
import { Text } from "@earendil-works/pi-tui";
import { completeLettaLogin } from "@/auth/complete-letta-login";
import { pollForToken, requestDeviceCode } from "@/auth/oauth";
import { settingsManager } from "@/settings-manager";
import { Picker } from "@/tui/picker";
import { sanitizeLine } from "@/tui/sanitize";

export class LoginDialog extends Picker {
  private abort = new AbortController();
  constructor(
    openUrl: ((url: string) => void) | undefined,
    close: () => void,
    render: () => void,
  ) {
    super("Sign in with Letta", close, false);
    this.replace([{ label: "Close", choose: close }]);
    const status = (message: string) => {
      const body = new Text(message, 0, 0);
      this.detail = (width) => [...body.render(width)];
      render();
    };
    const run = async () => {
      if (process.env.LETTA_API_KEY) {
        status("Unset LETTA_API_KEY before signing in.");
        return;
      }
      status("Requesting authorization code…");
      const device = await requestDeviceCode();
      if (this.abort.signal.aborted) return;
      status(
        sanitizeLine(device.user_code) +
          " · " +
          sanitizeLine(device.verification_uri_complete),
      );
      try {
        openUrl?.(device.verification_uri_complete);
      } catch {}
      const tokens = await pollForToken(
        device.device_code,
        device.interval,
        device.expires_in,
        settingsManager.getOrCreateDeviceId(),
        hostname(),
        this.abort.signal,
      );
      if (this.abort.signal.aborted) return;
      await completeLettaLogin(tokens, { activateCloudBackend: false });
      if (!this.abort.signal.aborted) close();
    };
    void run().catch((error) => {
      if (!this.abort.signal.aborted) status(sanitizeLine(error));
    });
  }
  dispose() {
    this.abort.abort();
  }
}
