import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { getRuntimeContext, getRuntimeSessionSource } from "@/runtime-context";
import {
  detectSandboxBackend,
  isShellPidIsolationEnabled,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_ENV_VAR, type SandboxBackend } from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";

interface ApplyShellSandboxOptions {
  availability?: SandboxAvailability;
  skipProcessIsolation?: boolean;
}

export interface ShellSandboxResult {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend | null;
}

export async function applyShellSandbox(
  launcher: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: ApplyShellSandboxOptions = {},
): Promise<ShellSandboxResult> {
  const unchanged: ShellSandboxResult = { launcher, env, backend: null };
  const requestedWorkspaceSandbox = getRuntimeContext()?.workspaceSandbox;
  if (requestedWorkspaceSandbox) {
    const available = options.availability ?? (await detectSandboxBackend());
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
    const wrapped = wrapLauncher(launcher, spec, available, {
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

  if (
    options.skipProcessIsolation ||
    getRuntimeSessionSource() !== "headless" ||
    !isShellPidIsolationEnabled(env)
  ) {
    return unchanged;
  }

  const available = options.availability ?? (await detectSandboxBackend());
  if (!available.backend) {
    return unchanged;
  }

  const spec = buildSandboxProfileSpec({
    profile: "process-only",
    enforcement: "best-effort",
  });
  const wrapped = wrapLauncher(launcher, spec, available, {
    context: "headless shell PID isolation",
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
