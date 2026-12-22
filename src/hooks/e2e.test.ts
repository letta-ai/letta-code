import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceKey } from "@/utils/workspace-trust";

const projectRoot = process.cwd();

const isWindows = process.platform === "win32";

interface TestEnv {
  baseDir: string;
  projectDir: string;
  fakeHome: string;
  markerFile: string;
}

function setupTestEnv(): TestEnv {
  const baseDir = join(
    tmpdir(),
    `hooks-e2e-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  const projectDir = join(baseDir, "project");
  const fakeHome = join(baseDir, "home");
  const markerFile = join(baseDir, "hook-marker.txt");

  mkdirSync(join(projectDir, ".letta"), { recursive: true });
  mkdirSync(join(fakeHome, ".letta"), { recursive: true });

  writeFileSync(
    join(fakeHome, ".letta", "settings.json"),
    JSON.stringify({ trustedWorkspaces: [workspaceKey(projectDir)] }),
  );
  return { baseDir, projectDir, fakeHome, markerFile };
}

function cleanup(env: TestEnv): void {
  try {
    rmSync(env.baseDir, { recursive: true, force: true });
  } catch {}
}

function writeHooksConfig(env: TestEnv, hooks: Record<string, unknown>): void {
  writeFileSync(
    join(env.projectDir, ".letta", "settings.json"),
    JSON.stringify({ hooks }),
  );
}

async function runCli(
  args: string[],
  env: TestEnv,
  options: { timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const { timeoutMs = 120000 } = options;

  return new Promise((resolve, reject) => {
    const proc = spawn("bun", [join(projectRoot, "src/index.ts"), ...args], {
      cwd: env.projectDir,
      env: {
        ...process.env,
        HOME: env.fakeHome,
        LETTA_CONFIG_DIR: join(env.fakeHome, ".letta"),
        LETTA_CODE_AGENT_ROLE: "subagent",
        LETTA_SKIP_KEYCHAIN_CHECK: "1",
      },
    });

    let stdout = "";
    let stderr = "";

    proc.stdout?.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on("data", (data) => {
      stderr += data.toString();
    });

    const timeout = setTimeout(() => {
      proc.kill();
      reject(
        new Error(
          `Timeout after ${timeoutMs}ms. stdout: ${stdout}, stderr: ${stderr}`,
        ),
      );
    }, timeoutMs);

    proc.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, exitCode: code });
    });

    proc.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

function readMarker(env: TestEnv): string {
  if (!existsSync(env.markerFile)) {
    return "";
  }
  return readFileSync(env.markerFile, "utf-8");
}

function hasApiKey(): boolean {
  return !!process.env.LETTA_API_KEY;
}

describe.skipIf(isWindows)("Hooks E2E Tests", () => {
  let env: TestEnv;

  beforeEach(() => {
    env = setupTestEnv();
  });

  afterEach(() => {
    cleanup(env);
  });

  describe("PreToolUse hooks", () => {
    test(
      "hook exit 2 blocks tool execution",
      async () => {
        if (!hasApiKey()) {
          console.log("SKIP: Missing LETTA_API_KEY");
          return;
        }

        writeHooksConfig(env, {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: `echo "BLOCKED_BY_HOOK" >> "${env.markerFile}" && echo "Hook blocked this tool" && exit 2`,
                },
              ],
            },
          ],
        });

        const result = await runCli(
          [
            "--new-agent",
            "-m",
            "haiku",
            "--yolo",
            "-p",
            "Read /etc/hostname",
            "--output-format",
            "json",
          ],
          env,
        );

        const marker = readMarker(env);
        expect(marker).toContain("BLOCKED_BY_HOOK");

        expect(result.exitCode).toBe(0);
      },
      { timeout: 180000 },
    );
  });

  describe("Multiple hooks", () => {
    test(
      "PreToolUse and PostToolUse fire in correct order",
      async () => {
        if (!hasApiKey()) {
          console.log("SKIP: Missing LETTA_API_KEY");
          return;
        }

        writeHooksConfig(env, {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: `echo "1:PreToolUse" >> "${env.markerFile}"`,
                },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "*",
              hooks: [
                {
                  type: "command",
                  command: `echo "2:PostToolUse" >> "${env.markerFile}"`,
                },
              ],
            },
          ],
        });

        await runCli(
          ["--new-agent", "-m", "haiku", "--yolo", "-p", "Read /etc/hostname"],
          env,
        );

        const marker = readMarker(env);

        expect(marker).toContain("1:PreToolUse");
        expect(marker).toContain("2:PostToolUse");

        const preIndex = marker.indexOf("1:PreToolUse");
        const postIndex = marker.indexOf("2:PostToolUse");
        expect(preIndex).toBeLessThan(postIndex);
      },
      { timeout: 180000 },
    );
  });
});
