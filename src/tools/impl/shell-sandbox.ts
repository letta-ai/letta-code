import { join } from "node:path";
import {
  getCrossBackendAgentsTreeRoots,
  safePathSegment,
} from "@/permissions/memory-perimeter";
import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import { resolveWorkspaceSandbox } from "@/permissions/workspace-sandbox";
import { getRuntimeContext } from "@/runtime-context";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";
import {
  detectSandboxBackend,
  isFsSandboxEnabled,
  resolveDefaultSandboxEnforcement,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_ENV_VAR, type SandboxBackend } from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";

interface ApplyShellSandboxOptions {
  availability?: SandboxAvailability;
}

export interface ShellSandboxResult {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend | null;
}

function resolveReadOnlyRuntimeInputs(
  env: NodeJS.ProcessEnv,
  agentId: string | null | undefined,
  executionSettings: RuntimeExecutionSettings | undefined,
): {
  agentIds: string[];
  memoryRoots: string[];
  agentsTreeRoots: string[];
  transcriptPath?: string;
} {
  const agentIds = new Set<string>();
  for (const candidate of [
    agentId,
    executionSettings?.parent_agent_id,
    env.LETTA_AGENT_ID,
    env.AGENT_ID,
    env.LETTA_PARENT_AGENT_ID,
  ]) {
    const trimmed = candidate?.trim();
    if (trimmed) agentIds.add(trimmed);
  }

  const agentsTreeRoots = getCrossBackendAgentsTreeRoots({ env });
  const memoryRoots = new Set<string>();
  for (const candidate of [
    executionSettings?.memory_directory,
    env.MEMORY_DIR,
    env.LETTA_MEMORY_DIR,
  ]) {
    const trimmed = candidate?.trim();
    if (trimmed) memoryRoots.add(trimmed);
  }
  for (const id of agentIds) {
    const segment = safePathSegment(id);
    if (!segment || segment !== id) continue;
    for (const tree of agentsTreeRoots) {
      memoryRoots.add(join(tree, id));
    }
  }

  const transcriptPath =
    executionSettings?.transcript_path?.trim() ||
    env.TRANSCRIPT_PATH?.trim() ||
    undefined;

  return {
    agentIds: [...agentIds],
    memoryRoots: [...memoryRoots],
    agentsTreeRoots,
    transcriptPath,
  };
}

export async function applyShellSandbox(
  launcher: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: ApplyShellSandboxOptions = {},
): Promise<ShellSandboxResult> {
  const unchanged: ShellSandboxResult = { launcher, env, backend: null };
  const runtimeContext = getRuntimeContext();
  const chdir = cwd.trim() || undefined;

  const requestedWorkspaceSandbox = runtimeContext?.workspaceSandbox;
  if (requestedWorkspaceSandbox) {
    const available = options.availability ?? (await detectSandboxBackend());
    const workspaceSandbox = resolveWorkspaceSandbox(
      requestedWorkspaceSandbox,
      { availability: available },
    );
    const spec = buildSandboxProfileSpec({
      profile: "workspace",
      root: workspaceSandbox.root,
      isolationRoot: workspaceSandbox.isolationRoot,
      env,
    });
    const wrapped = wrapLauncher(launcher, spec, available, {
      context: "workspace sandbox",
      chdir,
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

  const executionSettings = runtimeContext?.executionSettings;
  if (executionSettings?.sandbox_profile === "read-only") {
    if (!isFsSandboxEnabled(env) || env[SANDBOX_ENV_VAR]?.trim()) {
      return unchanged;
    }
    const available = options.availability ?? (await detectSandboxBackend());
    const { agentIds, memoryRoots, agentsTreeRoots, transcriptPath } =
      resolveReadOnlyRuntimeInputs(
        env,
        runtimeContext?.agentId,
        executionSettings,
      );
    const spec = buildSandboxProfileSpec({
      profile: "read-only",
      mode: "per-command",
      enforcement: resolveDefaultSandboxEnforcement(env),
      memoryRoots,
      agentIds,
      agentsTreeRoots,
      transcriptPath,
      env,
    });
    const wrapped = wrapLauncher(launcher, spec, available, {
      context: "read-only runtime sandbox",
      chdir,
    });
    if (!wrapped || wrapped.length === 0 || !available.backend) {
      return unchanged;
    }
    return {
      launcher: wrapped,
      env: { ...env, [SANDBOX_ENV_VAR]: available.backend },
      backend: available.backend,
    };
  }

  return unchanged;
}
