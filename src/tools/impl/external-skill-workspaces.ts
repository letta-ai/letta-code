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
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveScopedMemoryDir } from "@/agent/memory-filesystem";
import { cloudRepositoryRoots } from "@/utils/cloud-repository-roots";

export function resolveWorkerSkillRoots(
  cwd: string,
  parentAgentId: string,
  repositories: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): string[] {
  const roots = cloudRepositoryRoots(repositories);
  const repo =
    roots.find((root) => {
      const path = relative(root, cwd);
      return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    }) ??
    (roots.length === 1 && roots[0] && relative(dirname(roots[0]), cwd) === ""
      ? roots[0]
      : undefined);
  const memory = resolveScopedMemoryDir({ agentId: parentAgentId, env });
  const shared = fileURLToPath(
    new URL(
      import.meta.url.endsWith("/external-skill-workspaces.ts")
        ? "../../skills/builtin/shared"
        : "./skills/shared",
      import.meta.url,
    ),
  );
  return [
    ...(repo ? [join(repo, ".agents", "skills"), join(repo, ".skills")] : []),
    ...(memory ? [join(memory, "skills")] : []),
    shared,
  ];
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
