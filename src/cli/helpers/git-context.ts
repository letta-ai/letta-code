import { execGitProbe } from "@/utils/git-probe";

export interface GitContextSnapshot {
  isGitRepo: boolean;
  branch: string | null;
  status: string | null;
  recentCommits: string | null;
  gitUser: string | null;
}

export interface GatherGitContextOptions {
  cwd?: string;
  recentCommitLimit?: number;
  recentCommitFormat?: string;
  statusLineLimit?: number;
  timeoutMs?: number;
}

const GIT_ASYNC_TIMEOUT_MS = 10_000;

const pendingGit = new Map<string, Promise<string | null>>();

function runGitAsync(
  args: string[],
  cwd: string,
  timeoutMs = GIT_ASYNC_TIMEOUT_MS,
): Promise<string | null> {
  const key = JSON.stringify([cwd, args, timeoutMs]);
  const pending = pendingGit.get(key);
  if (pending) return pending;
  const result = readGit(args, cwd, timeoutMs).finally(() =>
    pendingGit.delete(key),
  );
  pendingGit.set(key, result);
  return result;
}

async function readGit(
  args: string[],
  cwd: string,
  timeoutMs = GIT_ASYNC_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const { stdout } = await execGitProbe(args, {
      cwd,
      timeoutMs,
      maxBuffer: 1024 ** 2,
    });
    return args[0] === "status"
      ? stdout.replace(/[\r\n]+$/, "")
      : stdout.trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`);
    }
    return null;
  }
}

function truncateLines(value: string, maxLines: number): string {
  const lines = value.split("\n");
  if (lines.length <= maxLines) {
    return value;
  }
  return (
    lines.slice(0, maxLines).join("\n") +
    `\n... and ${lines.length - maxLines} more changes`
  );
}

function formatGitUser(
  name: string | null,
  email: string | null,
): string | null {
  if (!name && !email) {
    return null;
  }
  if (name && email) {
    return `${name} <${email}>`;
  }
  return name || email;
}

export async function gatherGitContextSnapshot(
  options: GatherGitContextOptions = {},
): Promise<GitContextSnapshot> {
  const cwd = options.cwd ?? process.cwd();
  const recentCommitLimit = options.recentCommitLimit ?? 3;

  const git = (args: string[]) =>
    runGitAsync(args, cwd, options.timeoutMs).catch(() => null);
  if (!(await git(["rev-parse", "--git-dir"]))) {
    return {
      isGitRepo: false,
      branch: null,
      status: null,
      recentCommits: null,
      gitUser: null,
    };
  }

  const branch = await git(["branch", "--show-current"]);
  const fullStatus = await git(["status", "--short"]);
  const status =
    typeof fullStatus === "string" && options.statusLineLimit
      ? truncateLines(fullStatus, options.statusLineLimit)
      : fullStatus;
  const recentCommits = await git([
    "log",
    options.recentCommitFormat
      ? `--format=${options.recentCommitFormat}`
      : "--oneline",
    "-n",
    String(recentCommitLimit),
  ]);
  const userConfig = await git([
    "config",
    "--get-regexp",
    "^user\\.(name|email)$",
  ]);
  let userName: string | null = null;
  let userEmail: string | null = null;
  if (userConfig) {
    for (const line of userConfig.split("\n")) {
      if (line.startsWith("user.name "))
        userName = line.slice("user.name ".length);
      else if (line.startsWith("user.email "))
        userEmail = line.slice("user.email ".length);
    }
  }
  const gitUser = formatGitUser(userName, userEmail);

  return {
    isGitRepo: true,
    branch,
    status,
    recentCommits,
    gitUser,
  };
}

export interface LightGitContext {
  branch: string | null;
  recent_branches: string[];
}

export async function getGitContextAsync(
  cwd: string,
  options: { timeoutMs?: number } = {},
): Promise<LightGitContext | null> {
  const timeoutMs = options.timeoutMs ?? GIT_ASYNC_TIMEOUT_MS;
  if (!(await runGitAsync(["rev-parse", "--git-dir"], cwd, timeoutMs))) {
    return null;
  }

  const branch = await runGitAsync(
    ["branch", "--show-current"],
    cwd,
    timeoutMs,
  );

  const branchList = await runGitAsync(
    [
      "branch",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "--no-color",
    ],
    cwd,
    timeoutMs,
  );

  const recentBranches = branchList
    ? branchList
        .split("\n")
        .map((b) => b.trim())
        .filter((b) => b.length > 0 && b !== branch)
        .slice(0, 10)
    : [];

  return { branch, recent_branches: recentBranches };
}
