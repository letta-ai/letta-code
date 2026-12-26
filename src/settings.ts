import type { PermissionRules } from "./permissions/types";
import { exists, readFile, writeFile } from "./utils/fs.js";
import { resolveGlobalSettingsPath } from "./utils/settings-path.js";

export interface Settings {
  lastAgent: string | null;
  tokenStreaming: boolean;
  globalSharedBlockIds: Record<string, string>;
  permissions?: PermissionRules;
  env?: Record<string, string>;
  shiftEnterKeybindingInstalled?: boolean;
  wezTermDeleteFixInstalled?: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  lastAgent: null,
  tokenStreaming: false,
  globalSharedBlockIds: {},
};

function getSettingsPath(): string {
  return resolveGlobalSettingsPath();
}

export async function loadSettings(): Promise<Settings> {
  const settingsPath = getSettingsPath();

  try {
    if (!exists(settingsPath)) {
      await saveSettings(DEFAULT_SETTINGS);
      return DEFAULT_SETTINGS;
    }

    const content = await readFile(settingsPath);
    const settings = JSON.parse(content) as Settings;

    return { ...DEFAULT_SETTINGS, ...settings };
  } catch (error) {
    console.error("Error loading settings, using defaults:", error);
    return DEFAULT_SETTINGS;
  }
}

export async function saveSettings(settings: Settings): Promise<void> {
  const settingsPath = getSettingsPath();

  try {
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), {
      directoryMode: 0o700,
      mode: 0o600,
    });
  } catch (error) {
    console.error("Error saving settings:", error);
    throw error;
  }
}

export async function updateSettings(
  updates: Partial<Settings>,
): Promise<Settings> {
  const currentSettings = await loadSettings();
  const newSettings = { ...currentSettings, ...updates };
  await saveSettings(newSettings);
  return newSettings;
}

export async function getSetting<K extends keyof Settings>(
  key: K,
): Promise<Settings[K]> {
  const settings = await loadSettings();
  return settings[key];
}
