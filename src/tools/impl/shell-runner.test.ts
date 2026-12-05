import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { __testSetBackend } from "@/backend";
import {
  spawnWithLauncher,
  startShellProcess,
} from "@/tools/impl/shell-runner";

function stubbornProcessTreeLauncher(): string[] {
  const descendantScript = [
    'process.on("SIGTERM", () => {});',
    "setTimeout(() => process.exit(0), 7000);",
    "setInterval(() => {}, 1000);",
  ].join("");
  const launcherScript = [
    'const { spawn } = require("node:child_process");',
    'const descendant = spawn(process.execPath, ["-e", process.argv[1]], { stdio: "inherit" });',
    'process.stdout.write("descendant:" + descendant.pid + "\\n");',
    'process.on("SIGTERM", () => {});',
    "setTimeout(() => process.exit(0), 7000);",
    "setInterval(() => {}, 1000);",
  ].join("");
  return [process.execPath, "-e", launcherScript, descendantScript];
}

function isProcessStillRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const endCommand = stat.lastIndexOf(")");
      const state =
        endCommand === -1 ? "" : stat.slice(endCommand + 2, endCommand + 3);
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }

  if (process.platform === "darwin") {
    try {
      const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
      return state !== "" && !state.startsWith("Z");
    } catch {
      return false;
    }
  }

  return true;
}

function expectProcessExited(pid: number): void {
  expect(pid).toBeGreaterThan(0);
  expect(isProcessStillRunning(pid)).toBe(false);
}

describe("shared shell process", () => {
  afterEach(() => {
    __testSetBackend(null);
  });

  test.skipIf(process.platform === "win32")(
    "supports writable PTY processes",
    async () => {
      const running = startShellProcess(
        ["bash", "-c", 'read value; printf "read:%s" "$value"'],
        {
          cwd: process.cwd(),
          env: process.env,
          timeoutMs: 2000,
          tty: true,
        },
      );

      running.process.write("hello\n");
      const result = await running.completion;

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("read:hello");
    },
  );

  test("decodes split UTF-8 bytes before streaming output", async () => {
    let streamed = "";
    const running = startShellProcess(
      [
        process.execPath,
        "-e",
        "process.stdout.write(Buffer.from([0xf0, 0x9f])); setTimeout(() => process.stdout.write(Buffer.from([0x98, 0x80])), 25)",
      ],
      {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 1000,
        captureOutput: false,
        onOutput: (chunk) => {
          streamed += chunk;
        },
      },
    );

    await running.completion;
    expect(streamed).toBe("😀");
  });

  test("finishes forced termination when an exited launcher leaves inherited pipes open", async () => {
    let descendantPid = 0;
    let ready!: () => void;
    const inheritedPipes = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const running = startShellProcess(
      [
        process.execPath,
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });',
          'process.stdout.write("descendant:" + child.pid + "\\n");',
          "child.unref();",
        ].join(""),
      ],
      {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 0,
        onOutput(chunk) {
          const match = chunk.match(/descendant:(\d+)/);
          if (match) {
            descendantPid = Number(match[1]);
            ready();
          }
        },
      },
    );
    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await inheritedPipes;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(isProcessStillRunning(descendantPid)).toBe(true);
      running.process.kill("SIGKILL");
      await Promise.race([
        running.completion,
        new Promise((_, reject) => {
          completionTimer = setTimeout(
            () =>
              reject(
                new Error("Forced termination waited for inherited pipes"),
              ),
            1000,
          );
        }),
      ]);
    } finally {
      clearTimeout(completionTimer);
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {}
      }
    }
  }, 3000);

  test("force-kills a timed-out process tree that ignores graceful termination", async () => {
    let output = "";
    const startedAt = Date.now();

    let error: unknown;
    try {
      await spawnWithLauncher(stubbornProcessTreeLauncher(), {
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 500,
        onOutput: (chunk) => {
          output += chunk;
        },
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Command timed out");
    expect(Date.now() - startedAt).toBeLessThan(4000);

    const descendantPid = Number(output.match(/descendant:(\d+)/)?.[1]);
    expectProcessExited(descendantPid);
  }, 10_000);
});
