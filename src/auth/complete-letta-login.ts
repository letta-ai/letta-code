import type { TokenResponse } from "@/auth/oauth";
import { configureBackendMode } from "@/backend";
import { settingsManager } from "@/settings-manager";

interface CloudLoginSettingsWriter {
  updateSettings: typeof settingsManager.updateSettings;
  flush: typeof settingsManager.flush;
}

interface CompleteLettaLoginOptions {
  activateCloudBackend: boolean;
  persistBackendPreference?: boolean;
  settings?: CloudLoginSettingsWriter;
  now?: () => number;
}

export async function completeLettaLogin(
  tokens: TokenResponse,
  options: CompleteLettaLoginOptions,
): Promise<void> {
  const settings = options.settings ?? settingsManager;
  const now = options.now?.() ?? Date.now();
  settings.updateSettings({
    env: { LETTA_API_KEY: tokens.access_token },
    refreshToken: tokens.refresh_token,
    tokenExpiresAt: now + tokens.expires_in * 1000,
    ...(options.persistBackendPreference !== false
      ? { preferredBackendMode: "api" as const }
      : {}),
  });
  await settings.flush();

  if (options.activateCloudBackend) {
    configureBackendMode("api");
  }
}
