import { mkdir } from "node:fs/promises";
import { applyCommandShims } from "@/permissions/command-shims";
import {
  getBlockedCommands,
  getCommandPolicyConfigDir,
  getCommandPolicyDirectoryRoots,
  getCommandPolicyReadonlyRoots,
  isCommandPolicyProtectionActive,
} from "@/permissions/org-command-policy";
import {
  fileSandboxRules,
  isFilePolicyProtectionActive,
} from "@/permissions/org-file-policy";
import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { getRuntimeContext, getRuntimeSessionSource } from "@/runtime-context";
import {
  detectSandboxBackend,
  isShellPidIsolationEnabled,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { resolveDeniedExecutables } from "@/sandbox/executable-paths";
import {
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  type SandboxBackend,
  type SandboxSpec,
} from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";

interface ApplyShellSandboxOptions {
  availability?: SandboxAvailability;
  skipProcessIsolation?: boolean;
  scriptWorker?: boolean;
}

export interface ShellSandboxResult {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend | null;
}

async function applyCommandPolicyReadonlyRoots(
  spec: SandboxSpec,
  env: NodeJS.ProcessEnv,
  backend: SandboxBackend | null,
): Promise<void> {
  const readonlyRoots = getCommandPolicyReadonlyRoots(env).map((root) =>
    canonicalizeRoot(root),
  );
  const configDir = canonicalizeRoot(getCommandPolicyConfigDir(env));
  spec.filesystem.readonlyRoots = [
    ...new Set([...spec.filesystem.readonlyRoots, ...readonlyRoots]),
  ];
  spec.filesystem.noUnlinkLiterals = [
    ...new Set([...(spec.filesystem.noUnlinkLiterals ?? []), configDir]),
  ];
  if (backend === "bwrap") {
    const directoryRoots = getCommandPolicyDirectoryRoots(env).map((root) =>
      canonicalizeRoot(root),
    );
    await Promise.all(
      directoryRoots.map((root) =>
        mkdir(root, { recursive: true, mode: 0o700 }).catch(() => {}),
      ),
    );
  }
}

export async function applyShellSandbox(
  launcher: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: ApplyShellSandboxOptions = {},
): Promise<ShellSandboxResult> {
  const entries = getBlockedCommands();
  const protectPolicy =
    isCommandPolicyProtectionActive() || isFilePolicyProtectionActive();
  const names = entries
    .filter((e) => !e.command.includes(" "))
    .map((e) => e.command);
  if (entries.length) env = { ...env };
  const shimDir = await applyCommandShims(env, entries);
  if (
    shimDir &&
    launcher.at(-2) === "-lc" &&
    /(?:^|\/)(?:bash|zsh)$/.test(launcher.at(-3) ?? "")
  ) {
    const escaped = shimDir.replaceAll("'", "'\\''");
    launcher = [
      ...launcher.slice(0, -1),
      `export PATH='${escaped}':"$PATH"\n${launcher.at(-1)}`,
    ];
  }
  const unchanged: ShellSandboxResult = { launcher, env, backend: null };
  const requestedWorkspaceSandbox = getRuntimeContext()?.workspaceSandbox;
  const isolatePid =
    options.scriptWorker ||
    (!options.skipProcessIsolation &&
      getRuntimeSessionSource() === "headless" &&
      isShellPidIsolationEnabled(env));
  if (!requestedWorkspaceSandbox && !isolatePid && !protectPolicy)
    return unchanged;
  const available = options.availability ?? (await detectSandboxBackend());
  if (!requestedWorkspaceSandbox && !available.backend) return unchanged;
  const filePolicy = await fileSandboxRules(available.backend);
  const deny =
    names.length && shimDir && available.backend
      ? await resolveDeniedExecutables(names, env, cwd, shimDir)
      : {};
  if (requestedWorkspaceSandbox) {
    const workspaceSandbox = resolveWorkspaceSandbox(
      requestedWorkspaceSandbox,
      {
        availability: available,
      },
    );
    const spec = buildSandboxProfileSpec({
      profile: "workspace",
      root: workspaceSandbox.root,
      isolationRoot: workspaceSandbox.isolationRoot,
      env,
    });
    if (options.scriptWorker) spec.process.isolatePid = true;
    if (protectPolicy)
      await applyCommandPolicyReadonlyRoots(spec, env, available.backend);
    const wrapped = wrapLauncher(
      launcher,
      { ...spec, ...deny, ...filePolicy },
      available,
      {
        context: "workspace sandbox",
        chdir: cwd.trim() || undefined,
      },
    );
    if (!wrapped || wrapped.length === 0 || !available.backend) {
      throw new Error("workspace sandbox failed to wrap shell command");
    }
    return {
      launcher: wrapped,
      env: { ...env, [SANDBOX_ENV_VAR]: available.backend },
      backend: available.backend,
    };
  }

  const spec = buildSandboxProfileSpec({
    profile: "process-only",
    enforcement: "best-effort",
  });
  spec.process.isolatePid = isolatePid;
  if (options.scriptWorker) spec.process.dieWithParent = true;
  if (protectPolicy)
    await applyCommandPolicyReadonlyRoots(spec, env, available.backend);
  const wrapped = wrapLauncher(
    launcher,
    { ...spec, ...deny, ...filePolicy },
    available,
    {
      context:
        isolatePid && !protectPolicy
          ? "headless shell PID isolation"
          : "organization command policy",
      chdir: cwd.trim() || undefined,
    },
  );
  if (!wrapped || wrapped.length === 0) {
    return unchanged;
  }
  return {
    launcher: wrapped,
    env,
    backend: available.backend,
  };
}
