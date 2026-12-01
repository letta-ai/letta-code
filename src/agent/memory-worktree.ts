import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { validateMemoryConstraintsHead } from "@/agent/memory-constraints-audit";
import { GIT_DISABLE_COMMIT_SIGNING_ARGS } from "@/agent/memory-git-signing";
import { withMemoryOperation } from "@/agent/memory-operation";
import { debugLog } from "@/utils/debug";
import {
  getOwnProcessStartTime,
  isSameProcessRunning,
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

interface GitResult {
  stdout: string;
  stderr: string;
}

async function runGit(cwd: string, args: string[]): Promise<GitResult> {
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

async function tryRunGit(
  cwd: string,
  args: string[],
): Promise<GitResult | null> {
  try {
    return await runGit(cwd, args);
  } catch {
    return null;
  }
}

function normalizeGitPath(path: string, cwd: string): string {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

function buildReflectionWorktreeId(now: Date = new Date()): string {
  const timestamp = now
    .toISOString()
    .replace(/[^0-9]/g, "")
    .slice(0, 14);
  return `${timestamp}-${randomUUID().slice(0, 8)}`;
}

function summarizeReflectionCommitSubject(subject: string): string {
  const summary = subject
    .trim()
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, "")
    .trim();
  return summary || "reflection memory updates";
}

async function buildReflectionMergeMessage(
  parentMemoryDir: string,
  branchName: string,
): Promise<string> {
  const result = await tryRunGit(parentMemoryDir, [
    "log",
    "-1",
    "--pretty=%s",
    branchName,
  ]);
  const summary = summarizeReflectionCommitSubject(result?.stdout ?? "");
  return `merge(reflection): ${summary}`;
}

export interface ReflectionMemoryWorktree {
  id: string;
  parentMemoryDir: string;
  worktreeBaseDir: string;
  worktreeDir: string;
  branchName: string;
  baseHead: string;
  gitCommonDir: string;
}

export interface CreateReflectionMemoryWorktreeOptions {
  parentMemoryDir: string;
  now?: Date;
  label?: string;
}

interface WorktreeListEntry {
  path: string;
  branch?: string;
  prunable: boolean;
}

function parseWorktreeListPorcelain(output: string): WorktreeListEntry[] {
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

function isManagedWorktreeEntry(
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
  const result = await tryRunGit(worktreeDir, ["rev-parse", "--git-dir"]);
  if (!result) return null;
  const gitDir = normalizeGitPath(result.stdout, worktreeDir);
  return gitDir || null;
}

async function writeWorktreeOwner(worktreeDir: string): Promise<void> {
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

async function readWorktreeOwner(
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

export async function sweepAbandonedMemoryWorktrees(
  parentMemoryDir: string,
): Promise<number> {
  const resolvedParent = resolve(parentMemoryDir);
  const listed = await tryRunGit(resolvedParent, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  if (!listed) return 0;

  const entries = parseWorktreeListPorcelain(listed.stdout);
  let removed = 0;
  let needsPrune = false;

  for (const entry of entries) {
    if (resolve(entry.path) === resolvedParent) continue;
    if (!isManagedWorktreeEntry(resolvedParent, entry)) continue;

    if (entry.prunable || !existsSync(entry.path)) {
      needsPrune = true;
      if (entry.branch?.startsWith("letta/")) {
        await tryRunGit(resolvedParent, ["branch", "-D", entry.branch]);
      }
      removed += 1;
      continue;
    }

    const owner = await readWorktreeOwner(entry.path);
    if (!owner) continue;
    if (await isSameProcessRunning(owner)) continue;

    await cleanupWorktreeAndBranch(
      resolvedParent,
      entry.path,
      entry.branch ?? "",
      { force: true },
    );
    debugLog(
      "memfs-git",
      "swept abandoned memory worktree path=%s branch=%s ownerPid=%d",
      entry.path,
      entry.branch ?? "<detached>",
      owner.pid,
    );
    removed += 1;
  }

  if (needsPrune) {
    await tryRunGit(resolvedParent, ["worktree", "prune"]);
  }

  return removed;
}

export async function createReflectionMemoryWorktreeUnlocked(
  options: CreateReflectionMemoryWorktreeOptions,
): Promise<ReflectionMemoryWorktree> {
  const parentMemoryDir = resolve(options.parentMemoryDir);
  await sweepAbandonedMemoryWorktrees(parentMemoryDir).catch(() => 0);

  const id = buildReflectionWorktreeId(options.now);
  const worktreeBaseDir = join(dirname(parentMemoryDir), "memory-worktrees");
  const label = options.label ?? "reflection";
  const worktreeDir = join(worktreeBaseDir, `${label}-${id}`);
  const branchName = `letta/${label}/${id}`;

  await mkdir(worktreeBaseDir, { recursive: true });

  const { stdout: baseHeadOut } = await runGit(parentMemoryDir, [
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  const baseHead = baseHeadOut.trim();
  if (!baseHead) {
    throw new Error(
      `Unable to create reflection memory worktree: ${parentMemoryDir} has no HEAD`,
    );
  }

  await runGit(parentMemoryDir, [
    "worktree",
    "add",
    worktreeDir,
    "-b",
    branchName,
    baseHead,
  ]);
  await writeWorktreeOwner(worktreeDir);

  const { stdout: commonDirOut } = await runGit(worktreeDir, [
    "rev-parse",
    "--git-common-dir",
  ]);
  const gitCommonDir = normalizeGitPath(commonDirOut, worktreeDir);
  debugLog(
    "memfs-git",
    "memory worktree created id=%s label=%s branch=%s dir=%s parent=%s baseHead=%s gitCommonDir=%s",
    id,
    label,
    branchName,
    worktreeDir,
    parentMemoryDir,
    baseHead,
    gitCommonDir,
  );

  return {
    id,
    parentMemoryDir,
    worktreeBaseDir,
    worktreeDir,
    branchName,
    baseHead,
    gitCommonDir,
  };
}

export async function createReflectionMemoryWorktree(
  options: CreateReflectionMemoryWorktreeOptions,
): Promise<ReflectionMemoryWorktree> {
  const parentMemoryDir = resolve(options.parentMemoryDir);
  return withMemoryOperation(parentMemoryDir, () =>
    createReflectionMemoryWorktreeUnlocked(options),
  );
}

export interface ReflectionMemoryScope {
  primaryRoot: string;
  writableRoots: string[];
  readonlyRoots: string[];
}

export function buildReflectionMemoryScope(
  worktree: ReflectionMemoryWorktree,
): ReflectionMemoryScope {
  return {
    primaryRoot: worktree.worktreeDir,
    writableRoots: [worktree.worktreeDir, worktree.gitCommonDir],
    readonlyRoots: [dirname(worktree.parentMemoryDir)],
  };
}

export function buildReflectionIntegrationMemoryScope(
  worktree: ReflectionMemoryWorktree,
): ReflectionMemoryScope {
  return {
    primaryRoot: worktree.worktreeDir,
    writableRoots: [
      worktree.worktreeDir,
      worktree.parentMemoryDir,
      worktree.gitCommonDir,
    ],
    readonlyRoots: [],
  };
}

export type ReflectionMemoryWorktreeFinalizeStatus =
  | "merged"
  | "no_changes"
  | "parent_dirty"
  | "merge_conflict"
  | "dirty_uncommitted"
  | "failed";

export interface ReflectionMemoryWorktreeFinalizeResult {
  status: ReflectionMemoryWorktreeFinalizeStatus;
  parentMemoryDir: string;
  reflectionWorktreeDir: string;
  reflectionBranch: string;
  commitCount: number;
  head?: string;
  summary: string;
  error?: string;
  failurePhase?: "reflection" | "integration";
}

export function reflectionIntegrationConsumesTranscript(
  result: ReflectionMemoryWorktreeFinalizeResult,
): boolean {
  return result.status === "merged" || result.status === "no_changes";
}

export function reflectionIntegrationShouldRecompile(
  result: ReflectionMemoryWorktreeFinalizeResult,
): boolean {
  return result.status === "merged";
}

async function getStatusPorcelain(cwd: string): Promise<string> {
  const { stdout } = await runGit(cwd, ["status", "--porcelain"]);
  return stdout.trim();
}

async function getCommitCount(
  worktree: ReflectionMemoryWorktree,
): Promise<number> {
  const { stdout } = await runGit(worktree.worktreeDir, [
    "rev-list",
    "--count",
    `${worktree.baseHead}..HEAD`,
  ]);
  return Number.parseInt(stdout.trim(), 10) || 0;
}

async function getHead(cwd: string): Promise<string | undefined> {
  const result = await tryRunGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  const head = result?.stdout.trim();
  return head || undefined;
}

export interface ReflectionMemoryWorktreeState {
  commitCount: number;
  dirty: boolean;
  head?: string;
}

export async function inspectReflectionMemoryWorktree(
  worktree: ReflectionMemoryWorktree,
): Promise<ReflectionMemoryWorktreeState> {
  return {
    commitCount: await getCommitCount(worktree),
    dirty: (await getStatusPorcelain(worktree.worktreeDir)).length > 0,
    head: await getHead(worktree.worktreeDir),
  };
}

async function cleanupWorktreeAndBranch(
  parentMemoryDir: string,
  worktreeDir: string,
  branchName: string,
  options: { force?: boolean } = {},
): Promise<void> {
  const removedWorktree = existsSync(worktreeDir);
  if (removedWorktree) {
    await tryRunGit(parentMemoryDir, [
      "worktree",
      "remove",
      ...(options.force ? ["--force"] : []),
      worktreeDir,
    ]);
  }
  if (branchName) {
    await tryRunGit(parentMemoryDir, [
      "branch",
      options.force ? "-D" : "-d",
      branchName,
    ]);
  }
}

export async function cleanupMemoryWorktree(
  worktree: ReflectionMemoryWorktree,
  options: { force?: boolean } = { force: true },
): Promise<void> {
  await cleanupWorktreeAndBranch(
    worktree.parentMemoryDir,
    worktree.worktreeDir,
    worktree.branchName,
    options,
  );
}

export type LandMemoryWorktreeStatus =
  | "landed"
  | "conflict"
  | "invalid"
  | "blocked"
  | "failed";

export interface LandMemoryWorktreeOptions {
  mergeMessage?: string;
  validate?: boolean | "on_merge";
  cleanupOnFailure?: boolean;
}

export interface LandMemoryWorktreeResult {
  status: LandMemoryWorktreeStatus;
  head?: string;
  summary: string;
}

export async function landMemoryWorktreeUnlocked(
  worktree: ReflectionMemoryWorktree,
  options: LandMemoryWorktreeOptions = {},
): Promise<LandMemoryWorktreeResult> {
  const shouldCleanupOnFailure = options.cleanupOnFailure !== false;
  const worktreeHead = await getHead(worktree.worktreeDir);
  if (!worktreeHead) {
    if (shouldCleanupOnFailure) {
      await cleanupMemoryWorktree(worktree, { force: true });
    }
    return {
      status: "failed",
      summary: "Worktree has no HEAD commit to land.",
    };
  }

  const liveHead = await getHead(worktree.parentMemoryDir);
  let targetCommit = worktreeHead;
  let createdMergeCommit = false;

  if (liveHead && liveHead !== worktreeHead) {
    const liveIsAncestor = await tryRunGit(worktree.worktreeDir, [
      "merge-base",
      "--is-ancestor",
      liveHead,
      worktreeHead,
    ]);
    if (!liveIsAncestor) {
      const detachResult = await tryRunGit(worktree.worktreeDir, [
        "checkout",
        "--detach",
        liveHead,
      ]);
      if (!detachResult) {
        if (shouldCleanupOnFailure) {
          await cleanupMemoryWorktree(worktree, { force: true });
        }
        return {
          status: "failed",
          summary: "Could not check out live HEAD in worktree to integrate.",
        };
      }

      const mergeMessage =
        options.mergeMessage ?? "merge(memory): integrate concurrent updates";
      const mergeResult = await tryRunGit(worktree.worktreeDir, [
        "merge",
        worktreeHead,
        "-m",
        mergeMessage,
      ]);
      if (!mergeResult) {
        await tryRunGit(worktree.worktreeDir, ["merge", "--abort"]);
        await tryRunGit(worktree.worktreeDir, [
          "checkout",
          worktree.branchName,
        ]);
        if (shouldCleanupOnFailure) {
          await cleanupMemoryWorktree(worktree, { force: true });
        }
        return {
          status: "conflict",
          summary:
            "Integrating worktree changes with newer live memory commits conflicted.",
        };
      }

      const mergedHead = await getHead(worktree.worktreeDir);
      if (!mergedHead) {
        if (shouldCleanupOnFailure) {
          await cleanupMemoryWorktree(worktree, { force: true });
        }
        return {
          status: "failed",
          summary: "Worktree merge produced no HEAD commit.",
        };
      }
      targetCommit = mergedHead;
      createdMergeCommit = true;
    }
  }

  const shouldValidate =
    options.validate === "on_merge"
      ? createdMergeCommit
      : options.validate !== false;
  if (shouldValidate) {
    const validation = validateMemoryConstraintsHead(worktree.worktreeDir);
    if (!validation.valid) {
      if (shouldCleanupOnFailure) {
        await cleanupMemoryWorktree(worktree, { force: true });
      }
      return {
        status: "invalid",
        summary: validation.output || "Committed memory fails validation.",
      };
    }
  }

  const ffResult = await tryRunGit(worktree.parentMemoryDir, [
    "merge",
    "--ff-only",
    targetCommit,
  ]);
  if (!ffResult) {
    if (shouldCleanupOnFailure) {
      await cleanupMemoryWorktree(worktree, { force: true });
    }
    return {
      status: "blocked",
      summary:
        "Live memory directory could not fast-forward because uncommitted changes overlap incoming updates.",
    };
  }

  await cleanupMemoryWorktree(worktree, { force: true });
  return {
    status: "landed",
    head: targetCommit,
    summary: `Landed commit ${targetCommit.slice(0, 7)} into live memory.`,
  };
}

export async function landMemoryWorktree(
  worktree: ReflectionMemoryWorktree,
  options: LandMemoryWorktreeOptions = {},
): Promise<LandMemoryWorktreeResult> {
  return withMemoryOperation(worktree.parentMemoryDir, () =>
    landMemoryWorktreeUnlocked(worktree, options),
  );
}

export async function finalizeReflectionMemoryWorktreeUnlocked(
  worktree: ReflectionMemoryWorktree,
  options: ReflectionMemoryWorktreeFinalizeOptions,
): Promise<ReflectionMemoryWorktreeFinalizeResult> {
  if (!existsSync(worktree.worktreeDir) && options.knownNoChanges) {
    const branchHead = (
      await tryRunGit(worktree.parentMemoryDir, [
        "rev-parse",
        "--verify",
        worktree.branchName,
      ])
    )?.stdout.trim();
    if (branchHead && branchHead !== worktree.baseHead) {
      throw new Error(
        `Cannot finalize missing reflection worktree ${worktree.worktreeDir} as no-op: ${worktree.branchName} advanced from ${worktree.baseHead} to ${branchHead}`,
      );
    }
    await cleanupWorktreeAndBranch(
      worktree.parentMemoryDir,
      worktree.worktreeDir,
      worktree.branchName,
      { force: true },
    );
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=no_changes worktreeMissing=true cleanedUp=true",
      worktree.id,
    );
    return {
      status: "no_changes",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount: 0,
      head: worktree.baseHead,
      summary: "Reflection made no memory commits.",
    };
  }

  const commitCount = await getCommitCount(worktree);
  const status = await getStatusPorcelain(worktree.worktreeDir);
  const head = await getHead(worktree.worktreeDir);

  if (status.length > 0) {
    await cleanupWorktreeAndBranch(
      worktree.parentMemoryDir,
      worktree.worktreeDir,
      worktree.branchName,
      { force: true },
    );
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=dirty_uncommitted commitCount=%d cleanedUp=true retryable=true",
      worktree.id,
      commitCount,
    );
    return {
      status: "dirty_uncommitted",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      summary:
        "Reflection memory worktree had uncommitted changes; it was cleaned up so the transcript can be retried.",
    };
  }

  if (!options.shouldMerge) {
    await cleanupWorktreeAndBranch(
      worktree.parentMemoryDir,
      worktree.worktreeDir,
      worktree.branchName,
      { force: true },
    );
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=failed commitCount=%d cleanedUp=true retryable=true",
      worktree.id,
      commitCount,
    );
    return {
      status: "failed",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      summary:
        "Reflection subagent did not complete successfully; the worktree was cleaned up so the transcript can be retried.",
    };
  }

  if (commitCount === 0) {
    await cleanupWorktreeAndBranch(
      worktree.parentMemoryDir,
      worktree.worktreeDir,
      worktree.branchName,
    );
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=no_changes cleanedUp=true",
      worktree.id,
    );
    return {
      status: "no_changes",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      summary: "Reflection made no memory commits.",
    };
  }

  if (options.requireAlreadyMerged) {
    const alreadyMerged = await tryRunGit(worktree.parentMemoryDir, [
      "merge-base",
      "--is-ancestor",
      worktree.branchName,
      "HEAD",
    ]);
    if (!alreadyMerged) {
      await cleanupWorktreeAndBranch(
        worktree.parentMemoryDir,
        worktree.worktreeDir,
        worktree.branchName,
        { force: true },
      );
      return {
        status: "failed",
        parentMemoryDir: worktree.parentMemoryDir,
        reflectionWorktreeDir: worktree.worktreeDir,
        reflectionBranch: worktree.branchName,
        commitCount,
        head,
        failurePhase: "integration",
        summary:
          options.failureSummary ??
          "The primary-agent integration conversation did not merge the reflection branch; the worktree was cleaned up so the transcript can be retried.",
      };
    }

    const mergedHead = await getHead(worktree.parentMemoryDir);
    await cleanupWorktreeAndBranch(
      worktree.parentMemoryDir,
      worktree.worktreeDir,
      worktree.branchName,
    );
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=merged integration=primary_agent commitCount=%d parentHead=%s cleanedUp=true",
      worktree.id,
      commitCount,
      mergedHead ?? "<none>",
    );
    return {
      status: "merged",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head: mergedHead,
      summary: `Primary agent integrated ${commitCount} reflection memory commit(s).`,
    };
  }

  debugLog(
    "memfs-git",
    "reflection merge attempt id=%s branch=%s parent=%s commitCount=%d",
    worktree.id,
    worktree.branchName,
    worktree.parentMemoryDir,
    commitCount,
  );
  const mergeMessage = await buildReflectionMergeMessage(
    worktree.parentMemoryDir,
    worktree.branchName,
  );
  const landed = await landMemoryWorktreeUnlocked(worktree, {
    mergeMessage,
    validate: true,
    cleanupOnFailure: true,
  });

  if (landed.status === "conflict") {
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=merge_conflict commitCount=%d cleanedUp=true retryable=true",
      worktree.id,
      commitCount,
    );
    return {
      status: "merge_conflict",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      summary:
        "Reflection produced memory updates, but merging them into the parent memory repo conflicted; the worktree was cleaned up so the transcript can be retried.",
    };
  }

  if (landed.status === "blocked") {
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=parent_dirty commitCount=%d cleanedUp=true retryable=true",
      worktree.id,
      commitCount,
    );
    return {
      status: "parent_dirty",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      summary:
        "Reflection produced memory updates, but the parent memory repo had uncommitted changes overlapping the update; the worktree was cleaned up so the transcript can be retried.",
    };
  }

  if (landed.status !== "landed") {
    debugLog(
      "memfs-git",
      "reflection finalized id=%s status=failed phase=integration commitCount=%d cleanedUp=true retryable=true error=%s",
      worktree.id,
      commitCount,
      landed.summary,
    );
    return {
      status: "failed",
      parentMemoryDir: worktree.parentMemoryDir,
      reflectionWorktreeDir: worktree.worktreeDir,
      reflectionBranch: worktree.branchName,
      commitCount,
      head,
      failurePhase: "integration",
      error: landed.summary,
      summary: `Reflection produced memory updates, but landing failed (${landed.summary}); the worktree was cleaned up so the transcript can be retried.`,
    };
  }

  debugLog(
    "memfs-git",
    "reflection finalized id=%s status=merged commitCount=%d parentHead=%s cleanedUp=true",
    worktree.id,
    commitCount,
    landed.head ?? "<none>",
  );
  return {
    status: "merged",
    parentMemoryDir: worktree.parentMemoryDir,
    reflectionWorktreeDir: worktree.worktreeDir,
    reflectionBranch: worktree.branchName,
    commitCount,
    head: landed.head,
    summary: `Merged ${commitCount} reflection memory commit(s) into parent memory main.`,
  };
}

export async function finalizeReflectionMemoryWorktree(
  worktree: ReflectionMemoryWorktree,
  options: ReflectionMemoryWorktreeFinalizeOptions,
): Promise<ReflectionMemoryWorktreeFinalizeResult> {
  return withMemoryOperation(worktree.parentMemoryDir, () =>
    finalizeReflectionMemoryWorktreeUnlocked(worktree, options),
  );
}

export interface ReflectionMemoryWorktreeFinalizeOptions {
  shouldMerge: boolean;
  knownNoChanges?: boolean;
  failureSummary?: string;
  requireAlreadyMerged?: boolean;
}
