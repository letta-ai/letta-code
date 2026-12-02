import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createIsolatedCliTestEnv } from "@/test-utils/test-process-env";

const bundle = process.env.LETTA_TEST_CLI_BUNDLE;
const driver = resolve(import.meta.dir, "../test-utils/pty-driver.mjs");

type DriverResult = {
  snaps: Record<string, string>;
  exitCode: number | null;
  failed: string | null;
  raw: string;
  orphans: string[];
};

function drive(planPath: string): Promise<DriverResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn("node", [driver, planPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolveResult(JSON.parse(stdout));
      } catch {
        reject(new Error(`PTY driver failed: ${stderr || stdout}`));
      }
    });
  });
}

describe.skipIf(!bundle)("built letta.js in a real PTY", () => {
  test(
    "starts, streams a turn, survives resize, and restores the shell on exit",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "letta-tui-pty-"));
      try {
        const planPath = join(dir, "plan.json");
        await writeFile(
          planPath,
          JSON.stringify({
            command: "node",
            args: [
              resolve(bundle ?? ""),
              "--backend",
              "local",
              "--new-agent",
              "-m",
              "openai/gpt-5.6-luna",
            ],
            cols: 90,
            rows: 26,
            cwd: dir,
            env: createIsolatedCliTestEnv({
              HOME: dir,
              LETTA_CONFIG_DIR: join(dir, ".letta"),
              LETTA_LOCAL_BACKEND_DIR: join(dir, "store"),
              LETTA_LOCAL_BACKEND_EXECUTOR: "deterministic",
              LETTA_SKIP_KEYCHAIN_CHECK: "1",
            }),
            steps: [
              { waitFor: "unrestricted|standard", timeout: 60000 },
              { wait: 300, snap: "ready" },
              { send: "   /exit" },
              { send: "\r" },
              { waitFor: "pong", timeout: 30000 },
              { snap: "turn" },
              { resize: [60, 12] },
              { wait: 600, snap: "small" },
              { resize: [90, 26] },
              { send: "/help" },
              { send: "\r" },
              { waitFor: "enter use command", timeout: 10000 },
              { send: "\x1b" },
              { wait: 300 },
              { send: "\x03" },
              { waitFor: "Press Ctrl\\+C again to exit", timeout: 5000 },
              { send: "\x03" },
              { expectExit: true },
            ],
          }),
        );
        const result = await drive(planPath);
        expect(result.failed).toBeNull();
        expect(result.snaps.ready).toContain("Letta Code v");
        expect(result.snaps.turn).toContain("/exit");
        expect(result.snaps.turn).toContain("pong");
        expect(result.snaps.small).toContain("pong");
        expect(result.snaps.small).toContain("unrestricted");
        expect(result.exitCode).toBe(0);
        expect(result.orphans).toEqual([]);
        const enter = result.raw.lastIndexOf("\x1b[?1049h");
        const leave = result.raw.lastIndexOf("\x1b[?1049l");
        expect(enter).toBeGreaterThan(-1);
        expect(leave).toBeGreaterThan(enter);
        const tail = result.raw.slice(leave);
        expect(tail).toContain("\x1b[?25h");
        expect(tail).not.toContain("pong");
        expect(result.raw.lastIndexOf("\x1b[?2004l")).toBeGreaterThan(
          result.raw.lastIndexOf("\x1b[?2004h"),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    { timeout: 120000 },
  );
});
