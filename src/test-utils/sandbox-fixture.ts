import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  detectSandboxBackend,
  type SandboxAvailability,
} from "@/sandbox/availability";
import type { SandboxBackend } from "@/sandbox/spec";

export type AvailableSandboxBackend = SandboxAvailability & {
  backend: SandboxBackend;
};

export interface TempDirTracker {
  makeTempDir: (prefix?: string) => string;
  cleanup: () => void;
}

export function createTempDirTracker(
  defaultPrefix = "sandbox-test-",
): TempDirTracker {
  const dirs: string[] = [];
  return {
    makeTempDir(prefix = defaultPrefix): string {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (dirs.length > 0) {
        rmSync(dirs.pop() as string, { recursive: true, force: true });
      }
    },
  };
}

export async function requireOsSandboxBackend(): Promise<AvailableSandboxBackend | null> {
  const availability = await detectSandboxBackend();
  if (!availability.backend) {
    if (process.env.LETTA_REQUIRE_OS_SANDBOX_TESTS === "1") {
      throw new Error(`OS sandbox required: ${availability.reason}`);
    }
    return null;
  }
  return { ...availability, backend: availability.backend };
}

export function getSeatbeltDefineValues(
  args: string[],
  prefix: string,
): string[] {
  const token = prefix.startsWith("-D") ? prefix : `-D${prefix}`;
  return args
    .filter((arg) => arg.startsWith(token) && arg.includes("="))
    .map((arg) => arg.slice(arg.indexOf("=") + 1));
}

export function getSeatbeltProfile(args: string[]): string {
  const idx = args.indexOf("-p");
  return idx >= 0 ? (args[idx + 1] ?? "") : "";
}

export interface SandboxBoundaryFixture {
  base: string;
  home: string;
  configDir: string;
  settingsFile: string;
  agentsTree: string;
  selfAgentDir: string;
  selfMemory: string;
  selfMemoryGit: string;
  selfWorktreesRoot: string;
  selfWorktree: string;
  victimMemory: string;
  victimSecret: string;
  transcriptsRoot: string;
  selfTranscriptSlice: string;
  victimTranscript: string;
  isolationRoot: string;
  workspaceRoot: string;
  siblingWorkspaceSecret: string;
  workspaceFile: string;
  workspaceSymlinkEscape: string;
  scratchDir: string;
  missingMemfs: string;
  env: NodeJS.ProcessEnv;
}

export function createSandboxBoundaryFixture(
  makeTempDir: (prefix?: string) => string,
  options: {
    prefix?: string;
    selfAgentId?: string;
    envBase?: NodeJS.ProcessEnv;
  } = {},
): SandboxBoundaryFixture {
  const selfAgentId = options.selfAgentId ?? "agent-self";
  const base = makeTempDir(options.prefix ?? "sandbox-os-");
  const home = join(base, "home");
  const configDir = join(home, ".letta");
  const settingsFile = join(configDir, "settings.json");
  const agentsTree = join(configDir, "agents");
  const selfAgentDir = join(agentsTree, selfAgentId);
  const selfMemory = join(selfAgentDir, "memory");
  const selfMemoryGit = join(selfMemory, ".git");
  const selfWorktreesRoot = join(selfAgentDir, "memory-worktrees");
  const selfWorktree = join(selfWorktreesRoot, "reflection-1");
  const victimMemory = join(agentsTree, "agent-victim", "memory");
  const victimSecret = join(victimMemory, "secret.md");
  const transcriptsRoot = join(configDir, "transcripts");
  const selfTranscriptDir = join(
    transcriptsRoot,
    selfAgentId,
    "multi-reflection-payloads",
  );
  const selfTranscriptSlice = join(selfTranscriptDir, "slice.json");
  const victimTranscript = join(
    transcriptsRoot,
    "agent-victim",
    "secret.jsonl",
  );
  const isolationRoot = join(base, "workspaces");
  const workspaceRoot = join(isolationRoot, "ws-self");
  const siblingWorkspace = join(isolationRoot, "ws-sibling");
  const siblingWorkspaceSecret = join(siblingWorkspace, "secret.txt");
  const workspaceFile = join(workspaceRoot, "code.txt");
  const workspaceSymlinkEscape = join(workspaceRoot, "escape-link.md");
  const scratchDir = join(configDir, "tmp", "sandbox", "run-test");
  const missingMemfs = join(configDir, "lc-local-backend", "memfs");

  mkdirSync(selfMemoryGit, { recursive: true });
  mkdirSync(selfWorktree, { recursive: true });
  mkdirSync(victimMemory, { recursive: true });
  mkdirSync(selfTranscriptDir, { recursive: true });
  mkdirSync(join(transcriptsRoot, "agent-victim"), { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(siblingWorkspace, { recursive: true });

  writeFileSync(settingsFile, '{"version":1}\n');
  writeFileSync(join(selfMemory, "fact.md"), "self-fact\n");
  writeFileSync(victimSecret, "victim-secret\n");
  writeFileSync(selfTranscriptSlice, '{"slice":1}\n');
  writeFileSync(victimTranscript, '{"secret":"nope"}\n');
  writeFileSync(workspaceFile, "workspace-data\n");
  writeFileSync(siblingWorkspaceSecret, "sibling-ws-secret\n");
  symlinkSync(victimSecret, workspaceSymlinkEscape);

  const env: NodeJS.ProcessEnv = {
    ...(options.envBase ?? process.env),
    HOME: home,
    LETTA_CONFIG_DIR: configDir,
    TMPDIR: scratchDir,
  };

  return {
    base,
    home,
    configDir,
    settingsFile,
    agentsTree,
    selfAgentDir,
    selfMemory,
    selfMemoryGit,
    selfWorktreesRoot,
    selfWorktree,
    victimMemory,
    victimSecret,
    transcriptsRoot,
    selfTranscriptSlice,
    victimTranscript,
    isolationRoot,
    workspaceRoot,
    siblingWorkspaceSecret,
    workspaceFile,
    workspaceSymlinkEscape,
    scratchDir,
    missingMemfs,
    env,
  };
}
