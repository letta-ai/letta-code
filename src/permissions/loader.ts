import { createHash } from "node:crypto";
import { type FSWatcher, readFileSync, watch } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { allowedProjectSettingsPath } from "@/permissions/org-file-policy";
import { settingsManager } from "@/settings-manager";
import { getErrorMessage } from "@/utils/error";
import { exists, readFile, writeFile } from "@/utils/fs.js";
import {
  canonicalize,
  hasGlobalConfigDirOverride,
  isHomeWorkingDirectory,
  resolveGlobalSettingsPath,
} from "@/utils/settings-path";
import { isRecord } from "@/utils/type-guards";
import { migratePermissionMode } from "./mode";
import {
  normalizePermissionRule,
  permissionRulesEquivalent,
} from "./rule-normalization";
import type { PermissionRules, PermissionRuleType } from "./types";

type SettingsPermissions = Omit<PermissionRules, "mode"> & {
  mode?: string;
  defaultMode?: string;
};

type SettingsFile = {
  permissions?: SettingsPermissions;
  [key: string]: unknown;
};

type UserSettingsPathsOptions = {
  configDir?: string;
  homeDir?: string;
  xdgConfigHome?: string;
};

type PermissionCacheEntry = {
  permissions: PermissionRules;
  sources: string[];
  signatures: Map<string, string>;
};

const permissionCache = new Map<string, PermissionCacheEntry>();
const watchers = new Map<string, FSWatcher>();

export function getUserSettingsPaths(options: UserSettingsPathsOptions = {}): {
  canonical: string;
  legacy?: string;
} {
  const homeDir = options.homeDir || process.env.HOME || homedir();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  if (options.configDir !== undefined) {
    env.LETTA_CONFIG_DIR = options.configDir;
  }
  const xdgConfigHome =
    options.xdgConfigHome ||
    process.env.XDG_CONFIG_HOME ||
    join(homeDir, ".config");

  return {
    canonical: resolveGlobalSettingsPath(env, homeDir),
    ...(hasGlobalConfigDirOverride(env)
      ? {}
      : { legacy: join(xdgConfigHome, "letta", "settings.json") }),
  };
}

function getPermissionSourcePaths(workingDirectory: string): string[] {
  const { canonical: userSettingsPath, legacy: legacyUserSettingsPath } =
    getUserSettingsPaths();
  const sources = [legacyUserSettingsPath, userSettingsPath].filter(
    (path): path is string => Boolean(path),
  );
  if (!settingsManager.isWorkspaceTrusted(workingDirectory)) return sources;
  workingDirectory = canonicalize(workingDirectory);
  for (const scope of ["project", "local"] as const) {
    const path = allowedProjectSettingsPath(workingDirectory, scope);
    if (path) sources.push(path);
  }
  return sources;
}

function readSettings(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `Failed to read permissions in ${path}: ${getErrorMessage(error)}`,
    );
  }
}

export function parseSettings(content: string, path: string): SettingsFile {
  try {
    let settings: unknown;
    try {
      settings = JSON.parse(content);
    } catch {
      throw new Error("invalid JSON");
    }
    if (!isRecord(settings)) {
      throw new Error("settings must be a JSON object");
    }

    if (settings.permissions !== undefined) {
      if (!isRecord(settings.permissions)) {
        throw new Error("permissions must be an object");
      }
      const permissions = settings.permissions;
      for (const key of [
        "allow",
        "deny",
        "ask",
        "alwaysAsk",
        "additionalDirectories",
      ]) {
        const rules = permissions[key];
        if (
          rules !== undefined &&
          (!Array.isArray(rules) ||
            rules.some((rule) => typeof rule !== "string"))
        ) {
          throw new Error(`permissions.${key} must be an array of strings`);
        }
      }
      for (const key of ["mode", "defaultMode"]) {
        const mode = permissions[key];
        if (
          mode !== undefined &&
          (typeof mode !== "string" || !migratePermissionMode(mode))
        ) {
          throw new Error(`permissions.${key} must be a valid permission mode`);
        }
      }
    }

    return settings as SettingsFile;
  } catch (error) {
    throw new Error(
      `Failed to parse permissions in ${path}: ${getErrorMessage(error)}`,
    );
  }
}

function cachedEntryMatchesSources(
  entry: PermissionCacheEntry,
  sources: string[],
  signatures: Map<string, string>,
): boolean {
  if (entry.sources.length !== sources.length) {
    return false;
  }
  for (let i = 0; i < sources.length; i += 1) {
    if (entry.sources[i] !== sources[i]) {
      return false;
    }
  }
  for (const source of sources) {
    if (entry.signatures.get(source) !== signatures.get(source)) {
      return false;
    }
  }
  return true;
}

function clonePermissions(permissions: PermissionRules): PermissionRules {
  const cloned: PermissionRules = {
    allow: [...(permissions.allow || [])],
    deny: [...(permissions.deny || [])],
    ask: [...(permissions.ask || [])],
    alwaysAsk: [...(permissions.alwaysAsk || [])],
    additionalDirectories: [...(permissions.additionalDirectories || [])],
  };
  if (permissions.mode) {
    cloned.mode = permissions.mode;
  }
  return cloned;
}

function invalidatePermissionSource(sourcePath: string): void {
  for (const [cacheKey, entry] of permissionCache) {
    if (entry.sources.includes(sourcePath)) {
      permissionCache.delete(cacheKey);
    }
  }
}

function invalidatePermissionSourcesInDirectory(directoryPath: string): void {
  for (const [cacheKey, entry] of permissionCache) {
    if (entry.sources.some((source) => dirname(source) === directoryPath)) {
      permissionCache.delete(cacheKey);
    }
  }
}

function shouldStartPermissionWatchers(): boolean {
  return (
    process.env.NODE_ENV !== "test" &&
    process.env.LETTA_DISABLE_PERMISSION_WATCHERS !== "1"
  );
}

function watchPath(path: string, onChange: () => void): void {
  if (watchers.has(path) || !exists(path)) {
    return;
  }

  try {
    const watcher = watch(path, { persistent: false }, onChange);
    watcher.unref?.();
    watcher.on("error", () => {
      watcher.close();
      watchers.delete(path);
      onChange();
    });
    watchers.set(path, watcher);
  } catch {}
}

function ensurePermissionWatchers(sources: string[]): void {
  if (!shouldStartPermissionWatchers()) {
    return;
  }

  for (const source of sources) {
    watchPath(source, () => invalidatePermissionSource(source));

    const directoryPath = dirname(source);
    watchPath(directoryPath, () =>
      invalidatePermissionSourcesInDirectory(directoryPath),
    );
  }
}

export function resetPermissionLoaderCacheForTests(): void {
  permissionCache.clear();
  for (const watcher of watchers.values()) {
    watcher.close();
  }
  watchers.clear();
}

export async function loadPermissions(
  workingDirectory: string = process.cwd(),
): Promise<PermissionRules> {
  const normalizedWorkingDirectory = canonicalize(workingDirectory);
  const sources = getPermissionSourcePaths(workingDirectory);
  const settingsFiles = new Map<string, string>();
  const signatures = new Map<string, string>();
  for (const source of sources) {
    const content = readSettings(source);
    if (content === undefined) continue;
    settingsFiles.set(source, content);
    signatures.set(source, createHash("sha256").update(content).digest("hex"));
  }
  const cacheKey = normalizedWorkingDirectory;
  const cached = permissionCache.get(cacheKey);

  if (cached && cachedEntryMatchesSources(cached, sources, signatures)) {
    ensurePermissionWatchers(sources);
    return clonePermissions(cached.permissions);
  }

  const merged: PermissionRules = {
    allow: [],
    deny: [],
    ask: [],
    alwaysAsk: [],
    additionalDirectories: [],
  };

  for (const [settingsPath, content] of settingsFiles) {
    const settings = parseSettings(content, settingsPath);
    if (settings.permissions) mergePermissions(merged, settings.permissions);
  }

  permissionCache.set(cacheKey, {
    permissions: clonePermissions(merged),
    sources,
    signatures,
  });
  ensurePermissionWatchers(sources);

  return clonePermissions(merged);
}

export async function loadPermissionMode(
  workingDirectory: string = process.cwd(),
): Promise<PermissionRules["mode"] | null> {
  const permissions = await loadPermissions(workingDirectory);
  return permissions.mode ?? null;
}

function mergePermissions(
  target: PermissionRules,
  source: SettingsPermissions,
): void {
  const configuredMode = source.mode ?? source.defaultMode;
  if (configuredMode !== undefined) {
    const mode = migratePermissionMode(configuredMode);
    if (mode) target.mode = mode;
  }
  if (source.allow) {
    target.allow = mergeRuleList(target.allow, source.allow);
  }
  if (source.deny) {
    target.deny = mergeRuleList(target.deny, source.deny);
  }
  if (source.ask) {
    target.ask = mergeRuleList(target.ask, source.ask);
  }
  if (source.alwaysAsk) {
    target.alwaysAsk = mergeRuleList(target.alwaysAsk, source.alwaysAsk);
  }
  if (source.additionalDirectories) {
    target.additionalDirectories = [
      ...(target.additionalDirectories || []),
      ...source.additionalDirectories,
    ];
  }
}

function mergeRuleList(
  existing: string[] | undefined,
  incoming: string[],
): string[] {
  const merged = [...(existing || [])];
  for (const rule of incoming) {
    if (!merged.some((current) => permissionRulesEquivalent(current, rule))) {
      merged.push(rule);
    }
  }
  return merged;
}

export async function savePermissionRule(
  rule: string,
  ruleType: PermissionRuleType,
  scope: "project" | "local" | "user",
  workingDirectory: string = process.cwd(),
): Promise<void> {
  if (
    scope !== "user" &&
    hasGlobalConfigDirOverride() &&
    isHomeWorkingDirectory(workingDirectory)
  ) {
    throw new Error(
      `Cannot save ${scope} permissions under HOME while LETTA_CONFIG_DIR is set`,
    );
  }

  const normalizedWorkingDirectory = canonicalize(workingDirectory);

  if (
    scope !== "user" &&
    !settingsManager.isWorkspaceTrusted(normalizedWorkingDirectory)
  ) {
    throw new Error("Run `letta trust` before saving project permissions.");
  }

  const settingsPath =
    scope === "user"
      ? getUserSettingsPaths().canonical
      : allowedProjectSettingsPath(normalizedWorkingDirectory, scope);
  if (!settingsPath)
    throw new Error("Cannot save permissions outside the workspace.");

  const content = readSettings(settingsPath);
  const settings =
    content === undefined ? {} : parseSettings(content, settingsPath);

  if (!settings.permissions) {
    settings.permissions = {};
  }
  if (!settings.permissions[ruleType]) {
    settings.permissions[ruleType] = [];
  }

  const normalizedRule = normalizePermissionRule(rule);

  if (
    !settings.permissions[ruleType].some((existingRule) =>
      permissionRulesEquivalent(existingRule, normalizedRule),
    )
  ) {
    settings.permissions[ruleType].push(normalizedRule);
  }

  await writeFile(
    settingsPath,
    JSON.stringify(settings, null, 2),
    scope === "user" ? { directoryMode: 0o700, mode: 0o600 } : undefined,
  );
  invalidatePermissionSource(settingsPath);

  if (scope === "local") {
    await ensureLocalSettingsIgnored(normalizedWorkingDirectory);
  }
}

async function ensureLocalSettingsIgnored(
  workingDirectory: string,
): Promise<void> {
  const gitignorePath = join(workingDirectory, ".gitignore");
  const pattern = ".letta/settings.local.json";

  try {
    let content = "";
    if (exists(gitignorePath)) {
      content = await readFile(gitignorePath);
    }

    if (!content.includes(pattern)) {
      const newContent = `${
        content + (content.endsWith("\n") ? "" : "\n") + pattern
      }\n`;
      await writeFile(gitignorePath, newContent);
    }
  } catch (_error) {}
}
