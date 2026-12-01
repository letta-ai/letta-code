import { getErrorMessage } from "@/utils/error";
import { loadPermissionMode } from "./loader";
import {
  migratePermissionMode,
  type PermissionMode,
  permissionMode,
  VALID_PERMISSION_MODES,
} from "./mode";

export type StartupPermissionModeResult =
  | {
      ok: true;
      mode: PermissionMode;
      source: "cli" | "settings" | "default";
    }
  | {
      ok: false;
      error: string;
    };

export function formatInvalidPermissionModeMessage(value: string): string {
  return `Invalid permission mode: ${value}. Valid modes: ${VALID_PERMISSION_MODES.join(", ")}`;
}

export async function applyStartupPermissionMode(options: {
  permissionModeValue?: string;
  yoloMode?: boolean;
  workingDirectory?: string;
}): Promise<StartupPermissionModeResult> {
  const { permissionModeValue, yoloMode = false } = options;

  if (yoloMode) {
    permissionMode.setMode("unrestricted");
    return { ok: true, mode: "unrestricted", source: "cli" };
  }

  if (permissionModeValue) {
    const migrated = migratePermissionMode(permissionModeValue);
    if (!migrated) {
      return {
        ok: false,
        error: formatInvalidPermissionModeMessage(permissionModeValue),
      };
    }
    permissionMode.setMode(migrated);
    return { ok: true, mode: migrated, source: "cli" };
  }

  try {
    const configuredMode = await loadPermissionMode(options.workingDirectory);
    if (configuredMode) {
      permissionMode.setMode(configuredMode);
      return { ok: true, mode: configuredMode, source: "settings" };
    }
  } catch (error) {
    return { ok: false, error: getErrorMessage(error) };
  }

  return { ok: true, mode: permissionMode.getMode(), source: "default" };
}
