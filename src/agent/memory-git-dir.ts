import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

export async function getMemoryGitDir(memoryDir: string): Promise<string> {
  const { stdout } = await promisify(execFile)(
    "git",
    ["-C", memoryDir, "rev-parse", "--git-dir"],
    { windowsHide: true },
  );
  return realpath(resolve(memoryDir, stdout.trim() || ".git"));
}
