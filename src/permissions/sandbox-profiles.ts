import { join } from "node:path";
import {
  buildSandboxSpec,
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  SANDBOX_READONLY_CONFIG_ENV,
  SANDBOX_READONLY_MEMORY_ENV,
  SANDBOX_SCRATCH_DIR_ENV,
  type SandboxBackend,
  type SandboxEnforcement,
  type SandboxSpec,
} from "@/sandbox/spec";
import { LOCAL_BACKEND_DIR_ENV } from "@/utils/local-backend-paths";
import { TRANSCRIPT_ROOT_ENV } from "@/utils/transcript-paths";
import {
  deriveAllowedTranscriptReadonlyRoots,
  deriveSelfAgentRootsForTrees,
  deriveWritableMemoryRootsForTrees,
  getCrossBackendAgentsTreeRoots,
  getLettaHomeRoot,
  getTranscriptTreeRoots,
} from "./memory-perimeter";

interface BasePerimeterInput {
  localBackendStorageDir?: string | null;
  agentsTreeRoots?: string[];
  transcriptTreeRoots?: string[];
  enforcement?: SandboxEnforcement;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

interface BaseAgentSandboxProfileInput extends BasePerimeterInput {
  readonlyRoots?: string[];
  harnessWritableRoots?: string[];
  ensureWritableRoots?: string[];
  scratchDir?: string | null;
  scratchpadDir?: string | null;
  backendMode?: string;
  agentIds?: Iterable<string>;
  transcriptPath?: string | null;
}

type SandboxProfileInput =
  | (BaseAgentSandboxProfileInput & {
      profile: "memory-write";
      memoryRoots: string[];
      allowExplicitTranscriptRootWrite?: boolean;
    })
  | (BaseAgentSandboxProfileInput & {
      profile: "read-only";
      memoryRoots?: string[];
    })
  | (BaseAgentSandboxProfileInput & {
      profile: "cross-agent";
      selfRoots: string[];
    })
  | (BasePerimeterInput & {
      profile: "workspace";
      root: string;
      isolationRoot: string;
    })
  | {
      profile: "process-only";
      enforcement?: SandboxEnforcement;
    };

function nonEmptyPaths(paths: Array<string | null | undefined>): string[] {
  return paths.filter((value): value is string => Boolean(value?.trim()));
}

function resolveLocalBackendStorageDir(
  input: Pick<BasePerimeterInput, "localBackendStorageDir" | "homeDir">,
  env: NodeJS.ProcessEnv,
): string {
  return (
    input.localBackendStorageDir?.trim() ||
    env[LOCAL_BACKEND_DIR_ENV]?.trim() ||
    join(getLettaHomeRoot(input.homeDir, env), "lc-local-backend")
  );
}

function resolvePerimeterTrees(
  input: BasePerimeterInput,
  env: NodeJS.ProcessEnv,
  excludeTranscriptRoot?: string | null,
): { agentsTreeRoots: string[]; transcriptTreeRoots: string[] } {
  const agentsTreeRoots =
    input.agentsTreeRoots !== undefined
      ? input.agentsTreeRoots.map(canonicalizeRoot)
      : getCrossBackendAgentsTreeRoots({
          env,
          homeDir: input.homeDir,
          localBackendStorageDir: input.localBackendStorageDir,
        });
  const rawTranscriptTrees =
    input.transcriptTreeRoots !== undefined
      ? input.transcriptTreeRoots.map(canonicalizeRoot)
      : getTranscriptTreeRoots({ env, homeDir: input.homeDir });
  const excluded = excludeTranscriptRoot
    ? canonicalizeRoot(excludeTranscriptRoot)
    : null;
  const transcriptTreeRoots = excluded
    ? rawTranscriptTrees.filter((root) => root !== excluded)
    : rawTranscriptTrees;
  return { agentsTreeRoots, transcriptTreeRoots };
}

function buildAgentSandboxSpec(
  input: BaseAgentSandboxProfileInput,
  config: {
    defaultWrite: "allow" | "deny";
    sourceRoots: string[];
    resolveWritableRoots: (agentsTreeRoots: string[]) => string[];
    includeSelfReadonly: boolean;
    allowLocalBackend: boolean;
    allowExplicitTranscriptRootWrite?: boolean;
  },
): SandboxSpec {
  const env = input.env ?? process.env;
  const explicitTranscriptRoot =
    config.allowExplicitTranscriptRootWrite && env[TRANSCRIPT_ROOT_ENV]?.trim()
      ? canonicalizeRoot(env[TRANSCRIPT_ROOT_ENV].trim())
      : null;

  const { agentsTreeRoots, transcriptTreeRoots } = resolvePerimeterTrees(
    input,
    env,
    explicitTranscriptRoot,
  );

  const scratchRoots = nonEmptyPaths([input.scratchDir, input.scratchpadDir]);
  const localBackendWritable =
    config.allowLocalBackend && input.backendMode === "local"
      ? [resolveLocalBackendStorageDir(input, env)]
      : [];

  const baseWritableRoots = nonEmptyPaths([
    ...scratchRoots,
    ...localBackendWritable,
    ...(input.harnessWritableRoots ?? []),
    explicitTranscriptRoot,
  ]);

  const writableRoots = config.resolveWritableRoots(agentsTreeRoots);
  const readonlyRoots = [
    ...(config.includeSelfReadonly
      ? deriveSelfAgentRootsForTrees(config.sourceRoots, agentsTreeRoots)
      : []),
    ...deriveAllowedTranscriptReadonlyRoots({
      agentIds: input.agentIds,
      memoryRoots: config.sourceRoots,
      agentsTreeRoots,
      transcriptTreeRoots,
      transcriptPath: input.transcriptPath,
      env,
      homeDir: input.homeDir,
    }),
    ...(input.readonlyRoots ?? []),
  ];

  const ensureWritableRoots = nonEmptyPaths([
    ...baseWritableRoots,
    ...writableRoots,
    ...(input.ensureWritableRoots ?? []),
  ]);

  return buildSandboxSpec({
    enforcement: input.enforcement ?? "fail-closed",
    filesystem: {
      defaultWrite: config.defaultWrite,
      baseWritableRoots,
      deniedRoots: [...agentsTreeRoots, ...transcriptTreeRoots],
      readonlyRoots,
      writableRoots,
      ensureWritableRoots,
    },
    process: { isolatePid: true, newSession: true },
  });
}

export function buildSandboxProfileSpec(
  input: SandboxProfileInput,
): SandboxSpec {
  switch (input.profile) {
    case "memory-write":
      return buildAgentSandboxSpec(input, {
        defaultWrite: "deny",
        sourceRoots: input.memoryRoots,
        resolveWritableRoots: (agentsTreeRoots) =>
          deriveWritableMemoryRootsForTrees(input.memoryRoots, agentsTreeRoots),
        includeSelfReadonly: true,
        allowLocalBackend: true,
        allowExplicitTranscriptRootWrite:
          input.allowExplicitTranscriptRootWrite,
      });
    case "read-only":
      return buildAgentSandboxSpec(input, {
        defaultWrite: "deny",
        sourceRoots: input.memoryRoots ?? [],
        resolveWritableRoots: () => [],
        includeSelfReadonly: true,
        allowLocalBackend: true,
      });
    case "cross-agent":
      return buildAgentSandboxSpec(input, {
        defaultWrite: "allow",
        sourceRoots: input.selfRoots,
        resolveWritableRoots: (agentsTreeRoots) =>
          deriveSelfAgentRootsForTrees(input.selfRoots, agentsTreeRoots),
        includeSelfReadonly: false,
        allowLocalBackend: false,
      });
    case "workspace": {
      const env = input.env ?? process.env;
      const { agentsTreeRoots, transcriptTreeRoots } = resolvePerimeterTrees(
        input,
        env,
      );
      return buildSandboxSpec({
        enforcement: input.enforcement ?? "fail-closed",
        filesystem: {
          defaultWrite: "deny",
          baseWritableRoots: [],
          deniedRoots: [
            input.isolationRoot,
            ...agentsTreeRoots,
            ...transcriptTreeRoots,
          ],
          readonlyRoots: [],
          writableRoots: [input.root],
          ensureWritableRoots: [],
        },
        process: { isolatePid: false, newSession: false },
      });
    }
    case "process-only":
      return buildSandboxSpec({
        enforcement: input.enforcement ?? "best-effort",
        filesystem: {
          defaultWrite: "allow",
          baseWritableRoots: [],
          deniedRoots: [],
          readonlyRoots: [],
          writableRoots: [],
          ensureWritableRoots: [],
        },
        process: {
          isolatePid: true,
          newSession: false,
          dieWithParent: false,
        },
      });
  }
}

export function buildSandboxChildEnv(options: {
  backend: SandboxBackend;
  scratchDir?: string;
  readonlyConfig?: boolean;
  readonlyMemory?: boolean;
  existingScratchpad?: string | null;
}): Record<string, string> {
  const env: Record<string, string> = {
    [SANDBOX_ENV_VAR]: options.backend,
  };
  if (options.scratchDir) {
    env[SANDBOX_SCRATCH_DIR_ENV] = options.scratchDir;
    env.TMPDIR = options.scratchDir;
    env.TMP = options.scratchDir;
    env.TEMP = options.scratchDir;
    if (!options.existingScratchpad?.trim()) {
      env.LETTA_SCRATCHPAD = options.scratchDir;
    }
  }
  if (options.readonlyConfig) {
    env[SANDBOX_READONLY_CONFIG_ENV] = "1";
  }
  if (options.readonlyMemory) {
    env[SANDBOX_READONLY_MEMORY_ENV] = "1";
  }
  return env;
}
