import { join, resolve } from "node:path";
import { resolveScopedMemoryDir } from "@/agent/memory-filesystem";
import {
  getGlobalModsDirectory,
  getLegacyGlobalExtensionsDirectory,
  LEGACY_LETTA_EXTENSIONS_DIR_ENV,
  LETTA_MODS_DIR_ENV,
} from "@/mods/paths";
import { canonicalizeRoot, pathExpression } from "@/sandbox/spec";
import {
  resolveGlobalConfigDir,
  resolveGlobalSettingsPath,
} from "@/utils/settings-path";
import { isWithinRoot } from "./memory-perimeter";
import { getBlockedCommands } from "./org-command-policy";
import { FILE_POLICY_DENIAL, getBlockedPaths } from "./org-file-policy";

export function hasOrgPolicyRules(): boolean {
  return getBlockedCommands().length > 0 || getBlockedPaths().length > 0;
}

export const PROJECT_CONFIG_PATTERNS = [
  ".letta/settings*.json",
  ".letta/mods",
  ".letta/extensions",
  ".letta/hooks",
];

const projectConfig = PROJECT_CONFIG_PATTERNS.map(
  (pattern) =>
    new RegExp(
      pathExpression(pattern, {
        absolute: false,
        ignoreCase: process.platform !== "linux",
      }),
    ),
);

export function protectedConfigDirectories(env: NodeJS.ProcessEnv): string[] {
  const config = resolveGlobalConfigDir(env);
  const dirs = [
    getGlobalModsDirectory(undefined, env),
    getLegacyGlobalExtensionsDirectory(undefined, env),
    join(config, "hooks"),
  ];
  for (const key of [LETTA_MODS_DIR_ENV, LEGACY_LETTA_EXTENSIONS_DIR_ENV]) {
    const dir = env[key]?.trim();
    if (dir) dirs.push(resolve(dir));
  }
  const memory = resolveScopedMemoryDir({ env });
  if (memory) dirs.push(join(memory, "mods"));
  return dirs;
}

export function isProtectedConfigPath(path: string): boolean {
  if (!hasOrgPolicyRules()) return false;
  const lexical = resolve(path).replaceAll("\\", "/");
  const real = canonicalizeRoot(lexical);
  if (projectConfig.some((re) => re.test(lexical) || re.test(real)))
    return true;
  const roots = [
    resolveGlobalSettingsPath(),
    ...protectedConfigDirectories(process.env),
  ];
  return roots.some(
    (root) =>
      isWithinRoot(lexical, root) || isWithinRoot(real, canonicalizeRoot(root)),
  );
}

export function assertConfigWriteAllowed(path: string): void {
  if (isProtectedConfigPath(path)) throw new Error(FILE_POLICY_DENIAL);
}
