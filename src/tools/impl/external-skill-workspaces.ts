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
import { isAbsolute, join } from "node:path";
import { resolveScopedMemoryDir } from "@/agent/memory-filesystem";
import { getSharedBuiltinSkillsDir } from "@/agent/skills";
import {
  cloudRepositoryRoots,
  scopeCloudRepositoryRoots,
} from "@/utils/cloud-repository-roots";

export function resolveExternalCodingAgentSkillRoots(
  cwd: string,
  parentAgentId: string,
  repositories: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  type?: string,
): string[] {
  const repos = scopeCloudRepositoryRoots(
    cwd,
    cloudRepositoryRoots(repositories),
  );
  const memory = resolveScopedMemoryDir({ agentId: parentAgentId, env });
  const skillRoots = [getSharedBuiltinSkillsDir()];
  for (const repo of repos) {
    if (type === "claude-code")
      skillRoots.push(join(repo, ".claude", "skills"));
    skillRoots.push(join(repo, ".agents", "skills"), join(repo, ".skills"));
  }
  if (memory) {
    const skills = join(memory, "skills");
    if (statSync(skills, { throwIfNoEntry: false })?.isDirectory())
      skillRoots.push(skills);
  }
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
      const source = await realpath(root).catch((error) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return undefined;
      });
      if (!source || seen.has(source) || !(await stat(source)).isDirectory())
        continue;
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
