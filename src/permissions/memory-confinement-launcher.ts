import {
  accessSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

import {
  expandMemoryPath,
  expandMemoryRootsWithWorktrees,
  resolveSandboxScratchDir,
} from "@/permissions/memory-perimeter";
import {
  buildSandboxChildEnv,
  buildSandboxProfileSpec,
} from "@/permissions/sandbox-profiles";
import type { SandboxAvailability } from "@/sandbox/availability";
import { blockedPathChecks } from "@/sandbox/bwrap";
import {
  canonicalizeRoot,
  type SandboxBackend,
  type SandboxEnforcement,
  type SandboxSpec,
} from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";
import { LOCAL_BACKEND_DIR_ENV } from "@/utils/local-backend-paths";
import { TRANSCRIPT_ROOT_ENV } from "@/utils/transcript-paths";
import {
  checkBlockerCreationError,
  checkConfigCreationError,
  mergeSandboxPolicy,
  validateFileBlocker,
} from "./sandbox-policy";

export type SandboxLauncherProfile =
  | "memory-write"
  | "read-only"
  | "cross-agent";

export interface MemoryConfinementLauncherInput {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  scratchDir?: string;
}

export interface MemoryConfinementLauncherResult {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend;
  scratchDir?: string;
  cleanup?: () => void;
}

export interface SandboxLauncherInput {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  profile: SandboxLauncherProfile;
  enforcement?: SandboxEnforcement;
  parentMemoryRoots?: string[];
  readonlyRoots?: string[];
  harnessWritableRoots?: string[];
  scratchDir?: string;
}

export interface SandboxLauncherResult {
  launcher: string[];
  env: NodeJS.ProcessEnv;
  backend: SandboxBackend | null;
  scratchDir?: string;
  cleanup?: () => void;
}

interface InternalSandboxLauncherOptions {
  allowExplicitTranscriptRootWrite: boolean;
  context: string;
  emptyLauncherError: string;
  missingMemoryRootsError: string;
  unavailableError: (reason: string) => string;
}

function normalizeExpandedPath(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!raw?.trim()) return undefined;
  return resolve(expandMemoryPath(raw, { env }));
}

function normalizeExpandedPaths(
  paths: string[] | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  if (!paths?.length) return [];
  return [
    ...new Set(
      paths
        .map((value) => normalizeExpandedPath(value, env))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
}

function isLocalBackendEnv(
  env: NodeJS.ProcessEnv,
  explicitLocalBackendDir: string | undefined,
): boolean {
  if (explicitLocalBackendDir) return true;
  const flag = env.LETTA_LOCAL_BACKEND_EXPERIMENTAL?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function canMountBlockedPathSync(path: string): boolean {
  const checks = blockedPathChecks(path);
  let step = checks.next();
  while (!step.done) {
    const { path, mode } = step.value;
    try {
      if (mode !== undefined) accessSync(path, mode);
      step = checks.next(
        mode === undefined && lstatSync(path).isSymbolicLink(),
      );
    } catch (error) {
      step = checks.throw(error);
    }
  }
  return step.value;
}

function applySandboxPolicySync(
  spec: SandboxSpec,
  env: NodeJS.ProcessEnv,
  backend: SandboxBackend | null,
) {
  const plan = mergeSandboxPolicy(spec, env, backend);
  if (!plan) return;
  for (const root of plan.policyDirs) {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
    } catch {}
  }
  for (const dir of plan.dirs) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      checkConfigCreationError(error);
    }
  }
  for (const file of plan.files) {
    try {
      writeFileSync(file, "{}\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      checkConfigCreationError(error);
    }
  }
  const { fileBlocker, blockedPaths } = spec;
  if (!fileBlocker || !blockedPaths) return;
  spec.blockedPaths = blockedPaths.filter(canMountBlockedPathSync);
  try {
    mkdirSync(dirname(fileBlocker), { recursive: true, mode: 0o700 });
    writeFileSync(fileBlocker, "", { flag: "wx", mode: 0 });
  } catch (error) {
    checkBlockerCreationError(error);
    validateFileBlocker(lstatSync(fileBlocker));
  }
}

function createLauncherInternal(
  input: SandboxLauncherInput,
  availability: SandboxAvailability,
  options: InternalSandboxLauncherOptions,
): SandboxLauncherResult {
  if (input.launcher.length === 0) {
    throw new Error(options.emptyLauncherError);
  }

  const enforcement: SandboxEnforcement = input.enforcement ?? "fail-closed";
  const allMemoryRoots = expandMemoryRootsWithWorktrees(
    [
      input.env.MEMORY_DIR,
      input.env.LETTA_MEMORY_DIR,
      ...(input.parentMemoryRoots ?? []),
    ],
    { env: input.env },
  );

  if (input.profile === "memory-write" && allMemoryRoots.length === 0) {
    throw new Error(options.missingMemoryRootsError);
  }

  if (!availability.backend && enforcement === "fail-closed") {
    throw new Error(options.unavailableError(availability.reason));
  }

  const explicitLocalBackendDir = normalizeExpandedPath(
    input.env[LOCAL_BACKEND_DIR_ENV],
    input.env,
  );
  const explicitTranscriptRoot = normalizeExpandedPath(
    input.env[TRANSCRIPT_ROOT_ENV],
    input.env,
  );
  const explicitTranscriptPath = normalizeExpandedPath(
    input.env.TRANSCRIPT_PATH,
    input.env,
  );
  const explicitScratchpad = normalizeExpandedPath(
    input.env.LETTA_SCRATCHPAD,
    input.env,
  );

  const specEnv: NodeJS.ProcessEnv = {
    ...input.env,
    ...(explicitLocalBackendDir
      ? { [LOCAL_BACKEND_DIR_ENV]: explicitLocalBackendDir }
      : {}),
    ...(explicitTranscriptRoot
      ? { [TRANSCRIPT_ROOT_ENV]: explicitTranscriptRoot }
      : {}),
    ...(explicitTranscriptPath
      ? { TRANSCRIPT_PATH: explicitTranscriptPath }
      : {}),
  };

  const needsScratchDir =
    input.profile === "memory-write" || input.profile === "read-only";
  let scratchDir = input.scratchDir?.trim()
    ? canonicalizeRoot(
        normalizeExpandedPath(input.scratchDir, input.env) ?? input.scratchDir,
      )
    : undefined;
  let allocatedScratchDir = false;
  if (!scratchDir && needsScratchDir && availability.backend) {
    scratchDir = resolveSandboxScratchDir({ env: specEnv });
    allocatedScratchDir = true;
  }

  const common = {
    readonlyRoots: normalizeExpandedPaths(input.readonlyRoots, input.env),
    harnessWritableRoots: normalizeExpandedPaths(
      input.harnessWritableRoots,
      input.env,
    ),
    scratchDir,
    scratchpadDir: explicitScratchpad,
    localBackendStorageDir: explicitLocalBackendDir,
    backendMode: isLocalBackendEnv(specEnv, explicitLocalBackendDir)
      ? "local"
      : undefined,
    agentIds: [input.env.LETTA_AGENT_ID, input.env.AGENT_ID]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
    transcriptPath: explicitTranscriptPath,
    enforcement,
    env: specEnv,
  };

  const spec: SandboxSpec =
    input.profile === "cross-agent"
      ? buildSandboxProfileSpec({
          ...common,
          profile: "cross-agent",
          selfRoots: allMemoryRoots,
        })
      : input.profile === "memory-write"
        ? buildSandboxProfileSpec({
            ...common,
            profile: "memory-write",
            memoryRoots: allMemoryRoots,
            allowExplicitTranscriptRootWrite:
              options.allowExplicitTranscriptRootWrite,
          })
        : buildSandboxProfileSpec({
            ...common,
            profile: "read-only",
            memoryRoots: allMemoryRoots,
          });

  let wrapped: string[] | null;
  try {
    applySandboxPolicySync(spec, specEnv, availability.backend);
    wrapped = wrapLauncher(input.launcher, spec, availability, {
      context: options.context,
    });
  } catch (error) {
    if (allocatedScratchDir && scratchDir) {
      rmSync(scratchDir, { recursive: true, force: true });
    }
    throw error;
  }

  if (!wrapped || !availability.backend) {
    if (allocatedScratchDir && scratchDir) {
      rmSync(scratchDir, { recursive: true, force: true });
    }
    return {
      launcher: input.launcher,
      env: { ...input.env },
      backend: null,
    };
  }

  const childEnv = buildSandboxChildEnv({
    backend: availability.backend,
    scratchDir,
    readonlyMemory: input.profile === "read-only",
    readonlyConfig: needsScratchDir,
    existingScratchpad: input.env.LETTA_SCRATCHPAD,
  });

  const dirToRemove = allocatedScratchDir ? scratchDir : undefined;
  return {
    launcher: wrapped,
    env: { ...input.env, ...childEnv },
    backend: availability.backend,
    ...(scratchDir ? { scratchDir } : {}),
    ...(dirToRemove
      ? {
          cleanup: () => {
            rmSync(dirToRemove, { recursive: true, force: true });
          },
        }
      : {}),
  };
}

export function createSandboxLauncherWithAvailability(
  input: SandboxLauncherInput,
  availability: SandboxAvailability,
): SandboxLauncherResult {
  return createLauncherInternal(input, availability, {
    allowExplicitTranscriptRootWrite: false,
    context: `sandbox launcher (${input.profile})`,
    emptyLauncherError: "Sandbox launcher requires a non-empty launcher.",
    missingMemoryRootsError:
      'Sandbox profile "memory-write" requires MEMORY_DIR, LETTA_MEMORY_DIR, or parentMemoryRoots.',
    unavailableError: (reason) =>
      `Sandbox profile "${input.profile}" is unavailable: ${reason}.`,
  });
}

export function createMemoryConfinementLauncherWithAvailability(
  input: MemoryConfinementLauncherInput,
  availability: SandboxAvailability,
): MemoryConfinementLauncherResult {
  const result = createLauncherInternal(
    {
      launcher: input.launcher,
      env: input.env,
      profile: "memory-write",
      enforcement: "fail-closed",
      scratchDir: input.scratchDir,
    },
    availability,
    {
      allowExplicitTranscriptRootWrite: true,
      context: "memory confinement",
      emptyLauncherError: "Memory confinement requires a non-empty launcher.",
      missingMemoryRootsError:
        "Memory confinement requires MEMORY_DIR or LETTA_MEMORY_DIR.",
      unavailableError: (reason) =>
        `Memory confinement is unavailable: ${reason}.`,
    },
  );
  if (!result.backend) {
    throw new Error("Memory confinement could not wrap the launcher.");
  }
  return { ...result, backend: result.backend };
}
