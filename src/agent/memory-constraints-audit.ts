import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execBounded } from "@/utils/bounded-process";
import { electronRunAsNodeEnv } from "@/utils/letta-cli-launcher";
import { MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT } from "./memory-constraints";

export interface MemoryConstraintsValidationResult {
  valid: boolean;
  output: string;
}

export async function validateMemoryConstraintsHead(
  memoryDir: string,
  timeoutMs = 30_000,
): Promise<MemoryConstraintsValidationResult> {
  const tempDir = await mkdtemp(join(tmpdir(), "letta-memory-audit-"));
  const validator = join(tempDir, "validator.cjs");
  const options = {
    cwd: memoryDir,
    env: {
      ...process.env,
      GIT_DIR: resolve(memoryDir, ".git"),
      GIT_WORK_TREE: resolve(memoryDir),
      GIT_INDEX_FILE: join(tempDir, "index"),
    },
    timeoutMs,
    maxBuffer: 1024 ** 2,
  };
  try {
    await execBounded("git", ["read-tree", "HEAD"], options);
    await writeFile(validator, MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT);
    const { stdout, stderr } = await execBounded(
      process.execPath,
      [validator, "--audit"],
      {
        ...options,
        env: { ...options.env, ...electronRunAsNodeEnv(process.execPath) },
      },
    );
    return { valid: true, output: (stdout + stderr).trim() };
  } catch (error) {
    const failure = error as Error & {
      code?: string | number;
      stdout?: string;
      stderr?: string;
    };
    const output =
      typeof failure.code === "number" &&
      ((failure.stdout ?? "") + (failure.stderr ?? "")).trim();
    return { valid: false, output: output || failure.message };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
