import type { Stats } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getRuntimeContext } from "@/runtime-context";
import { canMountBlockedPath } from "@/sandbox/bwrap";
import {
  canonicalizeRoot,
  type SandboxBackend,
  type SandboxSpec,
} from "@/sandbox/spec";
import { resolveGlobalSettingsPath } from "@/utils/settings-path";
import { isWithinRoot } from "./memory-perimeter";
import {
  getCommandPolicyConfigDir,
  getCommandPolicyDirectoryRoots,
  getCommandPolicyReadonlyRoots,
  isCommandPolicyProtectionActive,
} from "./org-command-policy";
import {
  hasOrgPolicyRules,
  PROJECT_CONFIG_PATTERNS,
  protectedConfigDirectories,
} from "./org-config-policy";
import {
  fileSandboxRules,
  isFilePolicyProtectionActive,
} from "./org-file-policy";

function configReadonlyRoots(
  spec: SandboxSpec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  backend: SandboxBackend,
  configs: string[],
) {
  const { defaultWrite, writableRoots, baseWritableRoots } = spec.filesystem;
  const roots = [...baseWritableRoots, ...writableRoots];
  const writable = (path: string) =>
    defaultWrite === "allow" || roots.some((root) => isWithinRoot(path, root));
  const dirs = new Set<string>();
  const files = new Set<string>();
  for (const config of configs) {
    const effective = { ...process.env, ...env, LETTA_CONFIG_DIR: config };
    const settings = canonicalizeRoot(resolveGlobalSettingsPath(effective));
    if (writable(settings)) files.add(settings);
    for (const dir of protectedConfigDirectories(effective).map(
      canonicalizeRoot,
    )) {
      if (writable(dir)) dirs.add(dir);
    }
  }
  if (backend === "seatbelt") spec.readonlyPathGlobs = PROJECT_CONFIG_PATTERNS;
  if (backend === "bwrap") {
    const context = getRuntimeContext();
    const globals = new Set(configs.map(canonicalizeRoot));
    for (const root of [
      cwd,
      env.USER_CWD,
      context?.workingDirectory,
      context?.workspaceSandbox?.root,
    ]) {
      if (!root) continue;
      const project = canonicalizeRoot(join(root, ".letta"));
      if (!writable(project)) continue;
      if (globals.has(project)) files.add(join(project, "settings.local.json"));
      else dirs.add(project);
    }
  }
  return { files, dirs };
}

export function checkConfigCreationError(error: unknown): void {
  if (
    !["EEXIST", "ENOENT", "EROFS", "EACCES"].includes(
      (error as NodeJS.ErrnoException).code ?? "",
    )
  )
    throw error;
}

export function mergeSandboxPolicy(
  spec: SandboxSpec,
  env: NodeJS.ProcessEnv,
  backend: SandboxBackend | null,
  cwd = env.USER_CWD || process.cwd(),
) {
  if (!backend) return;
  const configDir = getCommandPolicyConfigDir(env);
  const rules = fileSandboxRules(backend, configDir, env.HOME);
  const protectParent =
    isFilePolicyProtectionActive() || isCommandPolicyProtectionActive();
  if (!rules && !protectParent) return;
  const { hasRules, ...fileRules } = rules ?? {};
  Object.assign(spec, fileRules);
  const environments =
    protectParent && configDir !== getCommandPolicyConfigDir()
      ? [process.env, env]
      : [env];
  const configs = environments.map(getCommandPolicyConfigDir);
  const config =
    hasOrgPolicyRules() || hasRules
      ? configReadonlyRoots(spec, cwd, env, backend, configs)
      : { dirs: [], files: [] };
  const { filesystem } = spec;
  filesystem.readonlyRoots = [
    ...new Set([
      ...filesystem.readonlyRoots,
      ...config.files,
      ...config.dirs,
      ...environments
        .flatMap(getCommandPolicyReadonlyRoots)
        .map(canonicalizeRoot),
    ]),
  ];
  filesystem.noUnlinkLiterals = [
    ...new Set([
      ...(filesystem.noUnlinkLiterals ?? []),
      ...configs.map(canonicalizeRoot),
    ]),
  ];
  if (backend !== "bwrap") return;
  return {
    ...config,
    policyDirs: environments
      .flatMap(getCommandPolicyDirectoryRoots)
      .map(canonicalizeRoot),
  };
}

export function validateFileBlocker(stats: Stats): void {
  if (!stats.isFile() || stats.size !== 0 || (stats.mode & 0o777) !== 0)
    throw new Error("Invalid organization file policy blocker");
}

export function checkBlockerCreationError(error: unknown): void {
  if (
    !["EEXIST", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")
  )
    throw error;
}

export async function applySandboxPolicy(
  spec: SandboxSpec,
  env: NodeJS.ProcessEnv,
  backend: SandboxBackend | null,
  cwd?: string,
): Promise<void> {
  const plan = mergeSandboxPolicy(spec, env, backend, cwd);
  if (!plan) return;
  await Promise.all(
    plan.policyDirs.map((root) =>
      mkdir(root, { recursive: true, mode: 0o700 }).catch(() => {}),
    ),
  );
  await Promise.all([
    ...Array.from(plan.dirs, (dir) =>
      mkdir(dir, { mode: 0o700 }).catch(checkConfigCreationError),
    ),
    ...Array.from(plan.files, (file) =>
      writeFile(file, "{}\n", { flag: "wx", mode: 0o600 }).catch(
        checkConfigCreationError,
      ),
    ),
  ]);
  const { fileBlocker, blockedPaths } = spec;
  if (!fileBlocker || !blockedPaths) return;
  const mountable = await Promise.all(blockedPaths.map(canMountBlockedPath));
  spec.blockedPaths = blockedPaths.filter((_, i) => mountable[i]);
  try {
    await mkdir(dirname(fileBlocker), { recursive: true, mode: 0o700 });
    await writeFile(fileBlocker, "", { flag: "wx", mode: 0 });
  } catch (error) {
    checkBlockerCreationError(error);
    validateFileBlocker(await lstat(fileBlocker));
  }
}
