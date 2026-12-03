import { statSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveScopedMemoryDir } from "@/agent/memory-filesystem";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import { cloudRepositoryRoots } from "@/utils/cloud-repository-roots";

export function resolveExternalCodingAgentSkillRoots(
  cwd: string,
  parentAgentId: string,
  repositories: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  type?: string,
): string[] {
  const contains = (directory: string, path: string) => {
    const fromDirectory = relative(directory, path);
    return (
      fromDirectory !== ".." &&
      !fromDirectory.startsWith(`..${sep}`) &&
      !isAbsolute(fromDirectory)
    );
  };
  const roots = cloudRepositoryRoots(repositories);
  const repo =
    roots.find((root) => contains(root, cwd)) ??
    (roots.length === 1 && roots[0] && contains(cwd, roots[0])
      ? roots[0]
      : undefined);
  const memory = resolveScopedMemoryDir({ agentId: parentAgentId, env });
  const skillRoots = [getSharedBuiltinSkillsDir()];
  if (repo) {
    if (type === "claude-code")
      skillRoots.push(join(repo, ".claude", "skills"));
    skillRoots.push(join(repo, ".agents", "skills"), join(repo, ".skills"));
  }
  if (memory) skillRoots.push(join(memory, "skills"));
  const externalSkills = env.LETTA_EXTERNAL_SKILLS_DIRECTORY;
  if (
    externalSkills &&
    isAbsolute(externalSkills) &&
    statSync(externalSkills, { throwIfNoEntry: false })?.isDirectory()
  ) {
    skillRoots.push(externalSkills);
  }
  return skillRoots;
}

function ignoreMissingRoot(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

export async function stageExternalSkillWorkspaces(
  skillRoots: readonly string[],
  namespace: ".agents" | ".cursor",
): Promise<{ directories: string[]; [Symbol.asyncDispose](): Promise<void> }> {
  let staging: string | undefined;
  const cleanup = async () => {
    if (staging) await rm(staging, { recursive: true, force: true });
  };
  const directories: string[] = [];
  const seen = new Set<string>();
  try {
    for (const root of skillRoots) {
      const source = await realpath(root).catch(ignoreMissingRoot);
      if (!source || seen.has(source)) continue;
      const info = await stat(source).catch(ignoreMissingRoot);
      if (!info?.isDirectory()) continue;
      seen.add(source);
      staging ??= await mkdtemp(join(tmpdir(), "letta-worker-skills-"));
      const workspace = join(staging, String(directories.length));
      const config = join(workspace, namespace);
      await mkdir(config, { recursive: true });
      await cp(source, join(config, "skills"), {
        recursive: true,
        filter: async (path) => !(await lstat(path)).isSymbolicLink(),
      });
      directories.push(workspace);
    }
    return { directories, [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
