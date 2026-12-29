import { applyCommandShims } from "@/permissions/command-shims";
import {
  getBlockedCommands,
  isCommandPolicyProtectionActive,
} from "@/permissions/org-command-policy";
import { hasOrgPolicyRules } from "@/permissions/org-config-policy";
import {
  FILE_POLICY_DENIAL,
  filePolicyRules,
  isFilePolicyProtectionActive,
} from "@/permissions/org-file-policy";
import { applySandboxPolicy } from "@/permissions/sandbox-policy";
import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { getRuntimeContext, getRuntimeSessionSource } from "@/runtime-context";
import {
  detectSandboxBackend,
  isShellPidIsolationEnabled,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { resolveDeniedExecutables } from "@/sandbox/executable-paths";
import { SANDBOX_ENV_VAR, type SandboxBackend } from "@/sandbox/spec";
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

export async function applyOrgPolicySandbox(
  launcher: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  if (hasOrgPolicyRules()) {
    const result = await applyShellSandbox(launcher, cwd, env, {
      skipProcessIsolation: true,
    });
    if (
      result.backend !== "seatbelt" &&
      filePolicyRules().some((rule) => !result.backend || !rule.concrete)
    )
      throw new Error(FILE_POLICY_DENIAL);
    launcher = result.launcher;
    env = result.env;
  }
  const [executable, ...args] = launcher;
  if (!executable) throw new Error("Empty launcher");
  return { executable, args, env };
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
      await applySandboxPolicy(spec, env, available.backend, cwd);
    const wrapped = wrapLauncher(launcher, { ...spec, ...deny }, available, {
      context: "workspace sandbox",
      chdir: cwd.trim() || undefined,
    });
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
    await applySandboxPolicy(spec, env, available.backend, cwd);
  const wrapped = wrapLauncher(launcher, { ...spec, ...deny }, available, {
    context:
      isolatePid && !protectPolicy
        ? "headless shell PID isolation"
        : "organization command policy",
    chdir: cwd.trim() || undefined,
  });
  if (!wrapped || wrapped.length === 0) {
    return unchanged;
  }
  return {
    launcher: wrapped,
    env,
    backend: available.backend,
  };
}
