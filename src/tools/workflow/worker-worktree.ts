import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  addWorktreeSafely,
  resolvePrimaryWorktreeRoot,
  resolveRepoRoot,
  runGit,
} from "@/tools/impl/worktree-git";

export async function createWorkerWorktree(cwd: string, name: true | string) {
  const repoRoot = await resolveRepoRoot(cwd);
  const worktreePath = join(tmpdir(), `letta-worker-${randomUUID()}`);
  await addWorktreeSafely({
    repoRoot,
    worktreePath,
    branchName: typeof name === "string" ? name : undefined,
    baseRef: "HEAD",
  });
  return worktreePath;
}

export async function removeWorkerWorktree(cwd: string) {
  if (
    dirname(cwd) !== tmpdir() ||
    !/^letta-worker-[0-9a-f-]{36}$/.test(basename(cwd))
  ) {
    throw new Error("Not a temporary worker worktree.");
  }
  await runGit(
    ["worktree", "remove", "--force", cwd],
    await resolvePrimaryWorktreeRoot(cwd),
  );
}
