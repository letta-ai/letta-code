import { realpath } from "node:fs/promises";
import { execBounded } from "@/utils/bounded-process";

export async function getMemoryGitDir(memoryDir: string): Promise<string> {
  const { stdout } = await execBounded(
    "git",
    ["--git-dir=.git", "rev-parse", "--absolute-git-dir"],
    {
      cwd: memoryDir,
      timeoutMs: 5_000,
    },
  );
  return realpath(stdout.trim());
}
