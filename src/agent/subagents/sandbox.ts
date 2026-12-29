import { rm } from "node:fs/promises";
import { resolveSandboxScratchDir } from "@/permissions/memory-perimeter";
import { applySandboxPolicy } from "@/permissions/sandbox-policy";
import {
  buildSandboxChildEnv,
  buildSandboxProfileSpec,
} from "@/permissions/sandbox-profiles";
import {
  detectSandboxBackend,
  isFsSandboxEnabled,
  resolveDefaultSandboxEnforcement,
  type SandboxAvailability,
} from "@/sandbox/availability";
import {
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  type SandboxBackend,
  type SandboxSpec,
} from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";
import type {
  SubagentLaunchProfile,
  SubagentMemoryScope,
  SubagentSandboxProfile,
} from ".";

interface SubagentLauncher {
  command: string;
  args: string[];
}

export interface WrapSubagentLauncherInput {
  launcher: SubagentLauncher;
  sandbox?: SubagentSandboxProfile;
  launchProfile?: SubagentLaunchProfile;
  backendMode: string;
  memoryRoots: string[];
  inheritedPrimaryRoot: string | null;
  memoryScope?: SubagentMemoryScope;
  parentAgentId?: string | null;
  existingAgentId?: string | null;
  transcriptPath?: string | null;
  localBackendStorageDir?: string | null;
  scratchDir?: string | null;
  scratchpadDir?: string | null;
  subagentId?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  availability?: SandboxAvailability;
}

export interface WrapSubagentLauncherResult {
  command: string;
  args: string[];
  sandboxEnv: Record<string, string>;
  backend: SandboxBackend;
  scratchDir: string;
}

function collectUniquePaths(paths: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const value of paths) {
    const trimmed = value?.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

function resolveEffectiveSandboxProfile(
  input: Pick<WrapSubagentLauncherInput, "sandbox" | "launchProfile">,
): SubagentSandboxProfile {
  if (input.sandbox) return input.sandbox;
  return input.launchProfile === "memory-subagent" ? "memory-write" : "none";
}

function buildSubagentSandboxSpec(
  profile: Exclude<SubagentSandboxProfile, "none">,
  input: WrapSubagentLauncherInput,
  env: NodeJS.ProcessEnv,
  scratchDir: string,
  existingScratchpad: string | undefined,
): SandboxSpec | null {
  const common = {
    readonlyRoots: input.memoryScope?.readonlyRoots,
    scratchDir,
    scratchpadDir: existingScratchpad,
    localBackendStorageDir: input.localBackendStorageDir ?? undefined,
    backendMode: input.backendMode,
    agentIds: collectUniquePaths([
      input.parentAgentId,
      input.existingAgentId,
      env.LETTA_PARENT_AGENT_ID,
      env.LETTA_AGENT_ID,
      env.AGENT_ID,
    ]),
    transcriptPath: input.transcriptPath ?? env.TRANSCRIPT_PATH,
    enforcement: resolveDefaultSandboxEnforcement(env),
    env,
  };

  const writableMemoryRoots = input.memoryScope
    ? collectUniquePaths([
        ...input.memoryScope.writableRoots,
        input.memoryScope.primaryRoot ?? input.inheritedPrimaryRoot,
      ])
    : collectUniquePaths([...input.memoryRoots, input.inheritedPrimaryRoot]);

  if (profile === "memory-write") {
    if (writableMemoryRoots.length === 0) return null;
    return buildSandboxProfileSpec({
      ...common,
      profile: "memory-write",
      memoryRoots: writableMemoryRoots,
    });
  }

  if (profile === "read-only") {
    return buildSandboxProfileSpec({
      ...common,
      profile: "read-only",
      memoryRoots: collectUniquePaths([
        ...input.memoryRoots,
        input.inheritedPrimaryRoot,
        input.memoryScope?.primaryRoot,
        ...(input.memoryScope?.writableRoots ?? []),
      ]),
    });
  }

  return buildSandboxProfileSpec({
    ...common,
    profile: "cross-agent",
    selfRoots: writableMemoryRoots,
  });
}

export async function wrapSubagentLauncher(
  input: WrapSubagentLauncherInput,
): Promise<WrapSubagentLauncherResult | null> {
  const env = input.env ?? process.env;

  if (!isFsSandboxEnabled(env)) return null;
  if (env[SANDBOX_ENV_VAR]?.trim()) return null;

  const profile = resolveEffectiveSandboxProfile(input);
  if (profile === "none") return null;

  const existingScratchpad =
    input.scratchpadDir?.trim() || env.LETTA_SCRATCHPAD?.trim() || undefined;
  const scratchDir = input.scratchDir?.trim()
    ? canonicalizeRoot(input.scratchDir.trim())
    : resolveSandboxScratchDir({ runId: input.subagentId, env });

  const spec = buildSubagentSandboxSpec(
    profile,
    input,
    env,
    scratchDir,
    existingScratchpad,
  );
  if (!spec) return null;

  const availability = input.availability ?? (await detectSandboxBackend());
  await applySandboxPolicy(spec, env, availability.backend, input.cwd);
  const wrapped = wrapLauncher(
    [input.launcher.command, ...input.launcher.args],
    spec,
    availability,
    {
      context: `${profile} subagent sandbox`,
      ...(input.cwd ? { chdir: input.cwd } : {}),
    },
  );
  if (!wrapped || wrapped.length === 0 || !availability.backend) return null;

  const [command, ...args] = wrapped;
  const sandboxEnv = {
    ...buildSandboxChildEnv({
      backend: availability.backend,
      scratchDir,
      readonlyMemory: profile === "read-only",
      readonlyConfig: spec.filesystem.defaultWrite === "deny",
      existingScratchpad,
    }),
    LETTA_SCRATCHPAD: existingScratchpad ?? scratchDir,
  };

  return {
    command: command as string,
    args,
    sandboxEnv,
    backend: availability.backend,
    scratchDir,
  };
}

export async function cleanupSubagentScratchDirs(
  dirs: Iterable<string | null | undefined>,
  parentScratchpad?: string | null,
): Promise<void> {
  const canonicalParent = parentScratchpad?.trim()
    ? canonicalizeRoot(parentScratchpad.trim())
    : null;
  const seen = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir?.trim();
    if (!trimmed) continue;
    const canonical = canonicalizeRoot(trimmed);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    if (canonicalParent && canonical === canonicalParent) continue;
    try {
      await rm(trimmed, { recursive: true, force: true });
    } catch {}
  }
}
