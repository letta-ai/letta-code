import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  getLocalBackendMemoryFilesystemRoot,
  LOCAL_BACKEND_EXPERIMENTAL_ENV,
} from "@/backend/local/paths";
import {
  extractBackendFlag,
  hasInternalSandboxAppliedFlag,
  INTERNAL_SANDBOX_APPLIED_FLAG,
  parseCliArgs,
  preprocessCliArgs,
  stripInternalSandboxAppliedFlag,
} from "@/cli/args";
import { normalizeConversationShorthandFlags } from "@/cli/flag-utils";
import {
  inferBackendModeFromAgentId,
  resolveSubcommandBackendMode,
  type StartupBackendMode,
} from "@/cli/startup-backend-mode";
import {
  type ActiveCliSandboxProfile,
  validateConversationDefaultRequiresAgent,
  validatePrimaryStartupFlagConflicts,
  validateSandboxStartupOptions,
} from "@/cli/startup-flag-validation";
import { isHeadlessStartup } from "@/cli/startup-mode";
import {
  DREAM_HEADLESS_FLAGS,
  parseDreamOptions,
} from "@/cli/subcommands/dream-args";
import { NON_DREAM_SUBCOMMANDS } from "@/cli/subcommands/names";
import { resolveHeadlessMemfsPolicy } from "@/headless-memfs-policy";
import {
  expandMemoryPath,
  expandMemoryRootsWithWorktrees,
  getLettaHomeRoot,
  resolveSandboxScratchDir,
} from "@/permissions/memory-perimeter";
import { applySandboxPolicy } from "@/permissions/sandbox-policy";
import {
  buildSandboxChildEnv,
  buildSandboxProfileSpec,
} from "@/permissions/sandbox-profiles";
import {
  detectSandboxBackend,
  type SandboxAvailability,
} from "@/sandbox/availability";
import type { SandboxBackend, SandboxSpec } from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";
import { settingsManager } from "@/settings-manager";
import {
  electronRunAsNodeEnv,
  resolveLettaCliLauncher,
} from "@/utils/letta-cli-launcher";
import { getLocalBackendStorageDir } from "@/utils/local-backend-paths";
import {
  hasGlobalConfigDirOverride,
  resolveGlobalSettingsPath,
} from "@/utils/settings-path";

const DEFAULT_CLOUD_API_URL = "https://api.letta.com";

export interface PlanHeadlessSandboxReexecOptions {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  execPath?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
  homeDir?: string;
  stdinIsTTY?: boolean;
  detectBackend?: () => Promise<SandboxAvailability>;
}

type HeadlessSandboxReexecPlan =
  | {
      kind: "passthrough";
      args: string[];
    }
  | {
      kind: "reexec";
      profile: ActiveCliSandboxProfile;
      backend: SandboxBackend;
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
      cwd: string;
      scratchDir: string;
      spec: SandboxSpec;
    };

interface RunHeadlessSandboxReexecOptions {
  spawnProcess?: typeof spawn;
  cleanupScratchDir?: (scratchDir: string) => void;
}

interface MaybeReexecHeadlessSandboxOptions
  extends PlanHeadlessSandboxReexecOptions,
    RunHeadlessSandboxReexecOptions {
  onError?: (message: string) => void;
  onExit?: (code: number) => void;
  onSignalExit?: (signal: NodeJS.Signals) => void;
}

function hasSandboxFlagCandidate(args: string[]): boolean {
  const separatorIndex = args.indexOf("--");
  const searchable =
    separatorIndex === -1 ? args : args.slice(0, separatorIndex);
  return searchable.some(
    (arg) => arg === "--sandbox" || arg.startsWith("--sandbox="),
  );
}

function expandDreamArgsForSandboxCheck(args: string[]): string[] {
  if (args[0] !== "dream") {
    return args;
  }
  const [first, ...rest] = args.slice(1);
  const noDirArg = !first || first.startsWith("-");
  const optionArgs = noDirArg ? args.slice(1) : rest;
  if (
    noDirArg &&
    (optionArgs.includes("-h") || optionArgs.includes("--help"))
  ) {
    return ["--help"];
  }
  const parsed = parseDreamOptions(optionArgs);
  if ("error" in parsed) throw new Error(parsed.error);
  return ["-p", "dream", ...DREAM_HEADLESS_FLAGS, ...parsed.rest];
}

function resolveReexecBackendMode(options: {
  explicitBackendMode?: StartupBackendMode;
  specifiedAgentId: string | null;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): StartupBackendMode {
  const directMode =
    options.explicitBackendMode ??
    inferBackendModeFromAgentId(options.specifiedAgentId);
  if (directMode) {
    return directMode;
  }

  const localEnvValue = options.env[LOCAL_BACKEND_EXPERIMENTAL_ENV];
  const envBackendMode: StartupBackendMode | undefined =
    localEnvValue === undefined
      ? undefined
      : localEnvValue === "1" || localEnvValue.toLowerCase() === "true"
        ? "local"
        : "api";
  if (envBackendMode) {
    return envBackendMode;
  }

  const settingsPath = hasGlobalConfigDirOverride(options.env)
    ? resolveGlobalSettingsPath(options.env, options.homeDir)
    : join(options.homeDir, ".letta", "settings.json");
  const saved = settingsManager.readStartupBackendSettingsSync(settingsPath);
  const resolved = resolveSubcommandBackendMode({
    explicitBackendMode: undefined,
    envBackendMode: undefined,
    savedBackendMode: saved.preferredBackendMode,
    baseURL:
      options.env.LETTA_BASE_URL || saved.envBaseUrl || DEFAULT_CLOUD_API_URL,
    cloudBaseURL: DEFAULT_CLOUD_API_URL,
  });
  return resolved ?? "api";
}

function resolveScopedAgentMemoryRoot(options: {
  agentId: string;
  backendMode: StartupBackendMode;
  localBackendStorageDir: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): string {
  if (options.backendMode === "local") {
    return getLocalBackendMemoryFilesystemRoot(
      options.agentId,
      options.localBackendStorageDir,
    );
  }
  return join(
    getLettaHomeRoot(options.homeDir, options.env),
    "agents",
    options.agentId,
    "memory",
  );
}

export async function planHeadlessSandboxReexec(
  rawCliArgs: string[],
  options: PlanHeadlessSandboxReexecOptions = {},
): Promise<HeadlessSandboxReexecPlan> {
  if (hasInternalSandboxAppliedFlag(rawCliArgs)) {
    return {
      kind: "passthrough",
      args: stripInternalSandboxAppliedFlag(rawCliArgs),
    };
  }

  if (!hasSandboxFlagCandidate(rawCliArgs)) {
    return { kind: "passthrough", args: rawCliArgs };
  }

  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? env.HOME ?? homedir();
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;

  const expandedArgs = expandDreamArgsForSandboxCheck(rawCliArgs);
  const backendSelection = extractBackendFlag(expandedArgs);
  const subcommandArgs = backendSelection.args;

  if (subcommandArgs[0] && NON_DREAM_SUBCOMMANDS.has(subcommandArgs[0])) {
    return { kind: "passthrough", args: rawCliArgs };
  }

  const processedArgs = preprocessCliArgs([
    argv[0] ?? "node",
    argv[1] ?? "letta",
    ...subcommandArgs,
  ]);
  const { values, positionals } = parseCliArgs(processedArgs, true);

  if (values.help || values.version || values.info) {
    return { kind: "passthrough", args: rawCliArgs };
  }

  const normalizedConversation = normalizeConversationShorthandFlags({
    specifiedConversationId: values.conversation ?? null,
    specifiedAgentId: values.agent ?? null,
  });
  const specifiedConversationId =
    normalizedConversation.specifiedConversationId ?? null;
  const specifiedAgentId = normalizedConversation.specifiedAgentId ?? null;
  const specifiedAgentName = values.name ?? null;
  const forceNewAgent = values["new-agent"] ?? false;
  const forceNewConversation = values.new ?? false;
  const isHeadless = isHeadlessStartup(values, stdinIsTTY, positionals[2]);
  const computer = values.computer ?? values.environment ?? values.env ?? null;

  const activeProfile = validateSandboxStartupOptions({
    sandbox: values.sandbox,
    isHeadless,
    computer,
    ephemeral: values.ephemeral,
    forceNewAgent,
    specifiedAgentId,
    specifiedAgentName,
    specifiedConversationId,
    env,
  });
  if (!activeProfile) {
    return { kind: "passthrough", args: rawCliArgs };
  }

  validateConversationDefaultRequiresAgent({
    specifiedConversationId,
    specifiedAgentId,
    forceNew: forceNewAgent,
  });
  validatePrimaryStartupFlagConflicts({
    specifiedConversationId,
    specifiedAgentId,
    specifiedAgentName,
    forceNewAgent,
    forceNewConversation,
    shouldResume: values.resume ?? false,
    stateless: values.stateless,
    ephemeral: values.ephemeral,
    isHeadless,
    memfs: values.memfs,
    memfsStartup: values["memfs-startup"],
    env,
  });

  const backendMode = resolveReexecBackendMode({
    explicitBackendMode: backendSelection.backend,
    specifiedAgentId,
    homeDir,
    env,
  });
  if (
    activeProfile === "read-only" &&
    rawCliArgs[0] !== "dream" &&
    resolveHeadlessMemfsPolicy(
      values,
      env.LETTA_CODE_AGENT_ROLE === "subagent",
      backendMode === "local",
    ).createsLocalMemory
  ) {
    throw new Error(
      "Local --new-agent requires writable memory. With --sandbox read-only, use --agent <id>, add --no-memfs, or replace --new-agent with --ephemeral.",
    );
  }
  const localBackendStorageDir = getLocalBackendStorageDir(homeDir, env);
  const trimmedAgentId = specifiedAgentId?.trim();
  const memoryRoots = expandMemoryRootsWithWorktrees(
    [
      env.MEMORY_DIR,
      env.LETTA_MEMORY_DIR,
      trimmedAgentId
        ? resolveScopedAgentMemoryRoot({
            agentId: trimmedAgentId,
            backendMode,
            localBackendStorageDir,
            homeDir,
            env,
          })
        : undefined,
    ],
    {
      env,
      homeDir,
      cwd,
      includeWorktrees: activeProfile === "memory-write",
    },
  );
  const agentIds = trimmedAgentId ? [trimmedAgentId] : [];
  const scratchDir = resolveSandboxScratchDir({ homeDir, env });
  const rawScratchpad = env.LETTA_SCRATCHPAD?.trim();
  const explicitScratchpadDir = rawScratchpad
    ? resolve(cwd, expandMemoryPath(rawScratchpad, { env, homeDir }))
    : undefined;

  const commonProfileOptions = {
    scratchDir,
    scratchpadDir: explicitScratchpadDir,
    localBackendStorageDir,
    agentIds,
    enforcement: "fail-closed" as const,
    env,
    homeDir,
  };
  const spec =
    activeProfile === "cross-agent"
      ? buildSandboxProfileSpec({
          ...commonProfileOptions,
          profile: "cross-agent",
          selfRoots: memoryRoots,
        })
      : buildSandboxProfileSpec({
          ...commonProfileOptions,
          profile: activeProfile,
          memoryRoots,
          backendMode,
        });

  const availability = options.detectBackend
    ? await options.detectBackend()
    : await detectSandboxBackend({ platform });

  const childCliArgs = [INTERNAL_SANDBOX_APPLIED_FLAG, ...rawCliArgs];
  const baseLauncher = resolveLettaCliLauncher(childCliArgs, {
    env,
    argv,
    execPath,
    platform,
    cwd,
  });
  await applySandboxPolicy(spec, env, availability.backend, cwd);
  const wrapped = wrapLauncher(
    [baseLauncher.command, ...baseLauncher.args],
    spec,
    availability,
    {
      context: `--sandbox ${activeProfile}`,
      chdir: cwd,
    },
  );
  if (!wrapped || wrapped.length === 0 || !availability.backend) {
    throw new Error(
      `--sandbox ${activeProfile} requires a kernel sandbox backend (${availability.reason}).`,
    );
  }

  const [command, ...args] = wrapped;
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ...electronRunAsNodeEnv(baseLauncher.command),
    ...buildSandboxChildEnv({
      backend: availability.backend,
      scratchDir,
      existingScratchpad: rawScratchpad,
      readonlyMemory: activeProfile === "read-only",
      readonlyConfig:
        activeProfile === "memory-write" || activeProfile === "read-only",
    }),
  };

  return {
    kind: "reexec",
    profile: activeProfile,
    backend: availability.backend,
    command: command as string,
    args,
    env: childEnv,
    cwd,
    scratchDir,
    spec,
  };
}

export async function runHeadlessSandboxReexec(
  plan: Extract<HeadlessSandboxReexecPlan, { kind: "reexec" }>,
  options: RunHeadlessSandboxReexecOptions = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const spawnFn = options.spawnProcess ?? spawn;
  const cleanup =
    options.cleanupScratchDir ??
    ((dir: string) => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });

  let child: ReturnType<typeof spawn> | undefined;
  const forwardSigint = () => {
    try {
      child?.kill("SIGINT");
    } catch {}
  };
  const forwardSigterm = () => {
    try {
      child?.kill("SIGTERM");
    } catch {}
  };

  process.on("SIGINT", forwardSigint);
  process.on("SIGTERM", forwardSigterm);

  try {
    return await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      let settled = false;
      child = spawnFn(plan.command, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        stdio: "inherit",
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        rejectExit(error);
      });
      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        resolveExit({ code, signal });
      });
    });
  } finally {
    process.off("SIGINT", forwardSigint);
    process.off("SIGTERM", forwardSigterm);
    cleanup(plan.scratchDir);
  }
}

export async function maybeReexecHeadlessSandbox(
  rawCliArgs: string[],
  options: MaybeReexecHeadlessSandboxOptions = {},
): Promise<string[]> {
  let exitResult: { code: number | null; signal: NodeJS.Signals | null };
  try {
    const plan = await planHeadlessSandboxReexec(rawCliArgs, options);
    if (plan.kind === "passthrough") {
      return plan.args;
    }
    exitResult = await runHeadlessSandboxReexec(plan, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.onError) {
      options.onError(message);
    } else {
      console.error(`Error: ${message}`);
    }
    if (options.onExit) {
      options.onExit(1);
      return rawCliArgs;
    }
    process.exit(1);
  }

  if (exitResult.signal) {
    if (options.onSignalExit) {
      options.onSignalExit(exitResult.signal);
      return rawCliArgs;
    }
    process.kill(process.pid, exitResult.signal);
    await new Promise<never>(() => {});
  }

  if (options.onExit) {
    options.onExit(exitResult.code ?? 0);
    return rawCliArgs;
  }
  process.exit(exitResult.code ?? 0);
}
