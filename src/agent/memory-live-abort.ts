import { existsSync } from "node:fs";
import { join } from "node:path";
import { runGit } from "@/agent/memory-git";
import { getMemoryGitDir } from "@/agent/memory-git-dir";
import { debugLog, debugWarn } from "@/utils/debug";

type InProgressOperation = "rebase" | "merge" | "cherry-pick" | "revert";

export async function getPrimaryMemoryBranchBlocker(
  repoDir: string,
): Promise<string | null> {
  let checkout: string;
  try {
    const { stdout } = await runGit(repoDir, [
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    const head = stdout.trim();
    if (head === "refs/heads/main") return null;
    checkout = `on branch "${head.replace(/^refs\/heads\//, "")}"`;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === 1)) {
      throw error;
    }
    checkout = "in detached HEAD state";
  }
  return `Memory repo is ${checkout}. Switch to main and retry.`;
}

export async function tryRevParse(
  repoDir: string,
  ref: string,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoDir, [
      "rev-parse",
      "--verify",
      "--quiet",
      ref,
    ]);
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function detectInProgressOperation(
  repoDir: string,
): Promise<InProgressOperation | null> {
  try {
    const gitDir = await getMemoryGitDir(repoDir);
    if (
      existsSync(join(gitDir, "rebase-merge")) ||
      existsSync(join(gitDir, "rebase-apply"))
    ) {
      return "rebase";
    }
    if (existsSync(join(gitDir, "MERGE_HEAD"))) {
      return "merge";
    }
    if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) {
      return "cherry-pick";
    }
    if (existsSync(join(gitDir, "REVERT_HEAD"))) {
      return "revert";
    }
  } catch {}
  return null;
}

async function listUnmergedPaths(repoDir: string): Promise<string[]> {
  try {
    const { stdout } = await runGit(repoDir, [
      "diff",
      "--name-only",
      "--diff-filter=U",
      "-z",
    ]);
    return stdout.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

async function listUnstagedTrackedPaths(repoDir: string): Promise<string[]> {
  try {
    const { stdout } = await runGit(repoDir, ["diff", "--name-only", "-z"]);
    return stdout.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

async function pathExistsInHead(
  repoDir: string,
  relativePath: string,
): Promise<boolean> {
  try {
    await runGit(repoDir, ["cat-file", "-e", `HEAD:${relativePath}`]);
    return true;
  } catch {
    return false;
  }
}

export async function abortUnfinishedLiveOperationPreservingEdits(
  repoDir: string,
): Promise<boolean> {
  const operation = await detectInProgressOperation(repoDir);
  const unmerged = await listUnmergedPaths(repoDir);
  if (!operation && unmerged.length === 0) {
    return false;
  }

  for (const path of unmerged) {
    if (await pathExistsInHead(repoDir, path)) {
      await runGit(repoDir, [
        "restore",
        "--staged",
        "--worktree",
        "--source=HEAD",
        "--",
        path,
      ]);
    } else {
      await runGit(repoDir, ["rm", "-f", "--ignore-unmatch", "--", path]);
    }
  }

  let createdStash = false;
  if (operation) {
    const unstagedPaths = await listUnstagedTrackedPaths(repoDir);
    if (unstagedPaths.length > 0) {
      const stashBefore = await tryRevParse(repoDir, "refs/stash");
      await runGit(repoDir, [
        "stash",
        "push",
        "-m",
        "letta-abort-preserve",
        "--",
        ...unstagedPaths,
      ]);
      const stashAfter = await tryRevParse(repoDir, "refs/stash");
      createdStash = Boolean(stashAfter && stashAfter !== stashBefore);
    }

    if (operation === "rebase") {
      await runGit(repoDir, ["rebase", "--abort"]);
    } else if (operation === "merge") {
      await runGit(repoDir, ["merge", "--abort"]);
    } else if (operation === "cherry-pick") {
      await runGit(repoDir, ["cherry-pick", "--abort"]);
    } else if (operation === "revert") {
      await runGit(repoDir, ["revert", "--abort"]);
    }

    if (createdStash) {
      try {
        await runGit(repoDir, ["stash", "pop"]);
      } catch (error) {
        debugWarn(
          "memfs-git",
          `Stash pop conflicted after aborting ${operation} in ${repoDir}; keeping edits in stash: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        await runGit(repoDir, ["reset", "--hard", "HEAD"]);
      }
    }
  }

  debugLog(
    "memfs-git",
    `Aborted unfinished ${operation ?? "unmerged"} state in ${repoDir} (preservedEdits=${createdStash})`,
  );
  return true;
}
