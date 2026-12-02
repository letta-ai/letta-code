import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function stageClaudeSkillRoots(
  skillRoots: readonly string[],
): Promise<{ directories: string[]; cleanup: () => Promise<void> }> {
  const directories: string[] = [];
  let stagingRoot: string | undefined;
  const cleanup = async () => {
    if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
  };
  try {
    for (const skills of skillRoots) {
      const info = await stat(skills).catch((error) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR")
          return undefined;
        throw error;
      });
      // Outside Windows, a dangling link becomes usable when the checkout
      // creates the skills directory. Windows junctions need an existing target.
      if (info ? !info.isDirectory() : process.platform === "win32") continue;
      stagingRoot ??= await mkdtemp(join(tmpdir(), "letta-claude-skills-"));
      const directory = join(stagingRoot, String(directories.length));
      const claudeDir = join(directory, ".claude");
      await mkdir(claudeDir, { recursive: true });
      await symlink(
        skills,
        join(claudeDir, "skills"),
        process.platform === "win32" ? "junction" : "dir",
      );
      directories.push(directory);
    }
    return { directories, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
