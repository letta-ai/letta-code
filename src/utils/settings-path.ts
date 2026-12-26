import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";

export function resolveGlobalConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  const override = env.LETTA_CONFIG_DIR?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error("LETTA_CONFIG_DIR must be absolute");
    }
    return normalize(override);
  }
  return join(env.HOME || fallbackHome, ".letta");
}

export function resolveGlobalSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  return join(resolveGlobalConfigDir(env, fallbackHome), "settings.json");
}

export function hasGlobalConfigDirOverride(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(env.LETTA_CONFIG_DIR?.trim());
}

export function resolveGlobalStateDir(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  const legacyHome = env.LETTA_HOME?.trim();
  if (!hasGlobalConfigDirOverride(env) && legacyHome)
    return normalize(legacyHome);
  return resolveGlobalConfigDir(env, fallbackHome);
}

export function canonicalize(path: string): string {
  const absolutePath = resolve(path);
  try {
    return realpathSync.native(absolutePath);
  } catch {
    return absolutePath;
  }
}

export function isHomeWorkingDirectory(
  workingDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): boolean {
  return (
    canonicalize(workingDirectory) === canonicalize(env.HOME || fallbackHome)
  );
}

export function shouldIsolateHomeProjectConfig(
  workingDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): boolean {
  return (
    hasGlobalConfigDirOverride(env) &&
    isHomeWorkingDirectory(workingDirectory, env, fallbackHome)
  );
}

export function isProjectSettingsPathGlobal(
  workingDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): boolean {
  return (
    isHomeWorkingDirectory(workingDirectory, env, fallbackHome) ||
    resolve(workingDirectory, ".letta", "settings.json") ===
      resolveGlobalSettingsPath(env, fallbackHome)
  );
}

export function projectSettingsPath(
  directory: string,
  scope: "project" | "local",
): string | undefined {
  if (
    scope === "project"
      ? isProjectSettingsPathGlobal(directory)
      : shouldIsolateHomeProjectConfig(directory)
  )
    return;
  const folder = join(directory, ".letta");
  const path = join(
    folder,
    scope === "project" ? "settings.json" : "settings.local.json",
  );
  if (
    relative(folder, canonicalize(folder)) ||
    relative(path, canonicalize(path))
  )
    return;
  return path;
}
