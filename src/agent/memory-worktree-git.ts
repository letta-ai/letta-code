import { execFile as execFileCb } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { GIT_DISABLE_COMMIT_SIGNING_ARGS } from "@/agent/memory-git-signing";
import {
  getOwnProcessStartTime,
  type ProcessIdentity,
} from "@/utils/process-liveness";

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 30_000;
const WORKTREE_OWNER_FILE = "letta-worktree-owner.json";
const HARNESS_GIT_ENV = {
  GIT_AUTHOR_NAME: "Letta Code",
  GIT_AUTHOR_EMAIL: "noreply@letta.com",
  GIT_COMMITTER_NAME: "Letta Code",
  GIT_COMMITTER_EMAIL: "noreply@letta.com",
};

export interface WorktreeGitResult {
  stdout: string;
  stderr: string;
}

export async function runWorktreeGit(
  cwd: string,
  args: string[],
): Promise<WorktreeGitResult> {
  try {
    const allArgs = [...GIT_DISABLE_COMMIT_SIGNING_ARGS, ...args];
    const { stdout, stderr } = await execFile("git", allArgs, {
      cwd,
      env: {
        ...process.env,
        ...HARNESS_GIT_ENV,
      },
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024 * 5,
      windowsHide: true,
    });
    return {
      stdout: stdout?.toString() ?? "",
      stderr: stderr?.toString() ?? "",
    };
  } catch (error) {
    const err = error as Error & {
      stdout?: string;
      stderr?: string;
      code?: string | number;
    };
    const details = [err.message, err.stderr, err.stdout]
      .filter((part): part is string => Boolean(part?.trim()))
      .join("\n");
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}${details ? `: ${details}` : ""}`,
    );
  }
}

export async function tryRunWorktreeGit(
  cwd: string,
  args: string[],
): Promise<WorktreeGitResult | null> {
  try {
    return await runWorktreeGit(cwd, args);
  } catch {
    return null;
  }
}

export function normalizeGitPath(path: string, cwd: string): string {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

function summarizeReflectionCommitSubject(subject: string): string {
  const summary = subject
    .trim()
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, "")
    .trim();
  return summary || "reflection memory updates";
}

export async function buildReflectionMergeMessage(
  parentMemoryDir: string,
  ref: string,
): Promise<string> {
  const result = await tryRunWorktreeGit(parentMemoryDir, [
    "log",
    "-1",
    "--pretty=%s",
    ref,
  ]);
  const summary = summarizeReflectionCommitSubject(result?.stdout ?? "");
  return `merge(reflection): ${summary}`;
}

export interface WorktreeListEntry {
  path: string;
  branch?: string;
  prunable: boolean;
}

export function parseWorktreeListPorcelain(
  output: string,
): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = {
        path: line.slice("worktree ".length).trim(),
        prunable: false,
      };
    } else if (current && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : ref;
    } else if (current && line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

export function isManagedWorktreeEntry(
  parentMemoryDir: string,
  entry: WorktreeListEntry,
): boolean {
  if (entry.branch?.startsWith("letta/")) return true;
  const worktreeBaseDir = join(
    dirname(resolve(parentMemoryDir)),
    "memory-worktrees",
  );
  const rel = relative(worktreeBaseDir, resolve(entry.path));
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveWorktreeGitDir(
  worktreeDir: string,
): Promise<string | null> {
  const result = await tryRunWorktreeGit(worktreeDir, [
    "rev-parse",
    "--git-dir",
  ]);
  if (!result) return null;
  const gitDir = normalizeGitPath(result.stdout, worktreeDir);
  return gitDir || null;
}

export async function writeWorktreeOwner(worktreeDir: string): Promise<void> {
  const gitDir = await resolveWorktreeGitDir(worktreeDir);
  if (!gitDir) return;
  const started = await getOwnProcessStartTime();
  const owner: ProcessIdentity = {
    pid: process.pid,
    ...(started ? { started } : {}),
  };
  await writeFile(
    join(gitDir, WORKTREE_OWNER_FILE),
    JSON.stringify(owner),
    "utf-8",
  );
}

export async function readWorktreeOwner(
  worktreeDir: string,
): Promise<ProcessIdentity | null> {
  const gitDir = await resolveWorktreeGitDir(worktreeDir);
  if (!gitDir) return null;
  try {
    const raw = await readFile(join(gitDir, WORKTREE_OWNER_FILE), "utf-8");
    const parsed = JSON.parse(raw) as Partial<ProcessIdentity>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid)) {
      return null;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.started === "string"
        ? { started: parsed.started }
        : {}),
    };
  } catch {
    return null;
  }
}
