import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { SandboxSpec } from "./spec";

export async function resolveDeniedExecutables(
  names: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  shimDir: string,
): Promise<Pick<SandboxSpec, "deniedExecutables" | "deniedExecutablePaths">> {
  const dirs = new Set([
    ...(env.PATH ?? process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => resolve(cwd, dir)),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    join(env.HOME || homedir(), ".local", "bin"),
  ]);
  dirs.delete(shimDir);
  const paths: NonNullable<SandboxSpec["deniedExecutablePaths"]> = [];
  for (const name of names) {
    const blocker = join(shimDir, name);
    await Promise.all(
      [...dirs].map(async (dir) => {
        const path = join(dir, name);
        try {
          if (!(await stat(path)).isFile()) return;
          const target = await realpath(path);
          if (target !== blocker) paths.push({ path, target, blocker });
        } catch (error) {
          if (
            !["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            throw error;
        }
      }),
    );
  }
  return { deniedExecutables: names, deniedExecutablePaths: paths };
}
