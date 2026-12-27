import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __setShellProcessStarterForTests, bash } from "@/tools/impl/bash";
import { killBackgroundProcess } from "@/tools/impl/kill-bash";
import {
  __resetBackgroundRetentionConfigForTests,
  __setBackgroundRetentionConfigForTests,
  backgroundProcesses,
  clearBackgroundProcessCleanup,
} from "@/tools/impl/process_manager";
import {
  clearPendingMessages,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";

const isWindows = process.platform === "win32";

describe.skipIf(isWindows)("Bash background tools", () => {
  beforeEach(() => {
    __resetBackgroundRetentionConfigForTests();
  });

  afterEach(() => {
    __setShellProcessStarterForTests(null);
    setMessageQueueAdder(null);
    __resetBackgroundRetentionConfigForTests();
    const outputFiles = Array.from(backgroundProcesses.values())
      .map((proc) => proc.outputFile)
      .filter((filePath): filePath is string => Boolean(filePath));
    for (const proc of backgroundProcesses.values()) {
      proc.completionNotificationSuppressed = true;
      try {
        proc.process.kill("SIGTERM");
      } catch {}
    }
    backgroundProcesses.clear();
    clearPendingMessages();
    for (const outputFile of outputFiles) {
      if (fs.existsSync(outputFile)) {
        fs.rmSync(outputFile, { recursive: true, force: true });
      }
    }
  });

  test.each(["background", "yield", "exit", "kill", "abort"])(
    "%s command reports progress only while active",
    async (mode) => {
      const messages: string[] = [];
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const done = Promise.withResolvers<{
        stdout: string;
        stderr: string;
        exitCode: number;
      }>();
      let write = () => {};
      setMessageQueueAdder(({ text }) => messages.push(text));
      __setShellProcessStarterForTests((_, options) => {
        write = () => options.onOutput?.("working <1>\n", "stdout");
        jest.useFakeTimers();
        started.resolve();
        return {
          process: { kill() {}, interrupt() {}, write() {} },
          completion: done.promise,
          terminate() {},
        };
      });
      try {
        const launched = bash({
          command: "echo working",
          run_in_background: mode !== "yield",
          foregroundYieldMs: 10_000,
          signal: controller.signal,
        });
        await started.promise;
        if (mode === "yield") jest.advanceTimersByTime(10_000);
        const result = await launched;
        const id = result.content[0]?.text.match(/bash_\d+/)?.[0] ?? "";
        expect(backgroundProcesses.has(id)).toBe(true);
        write();
        jest.advanceTimersByTime(mode === "yield" ? 79_999 : 89_999);
        expect(messages).toHaveLength(0);
        if (mode === "kill") killBackgroundProcess(id);
        if (mode === "abort") controller.abort();
        if (mode === "background" || mode === "yield") {
          jest.advanceTimersByTime(1);
          expect(messages[0]).toContain("<status>running</status>");
          expect(messages[0]).toContain("duration_ms: 90000");
          expect(messages[0]).toContain("working &lt;1&gt;");
        }
        if (mode === "kill" || mode === "abort")
          expect(jest.getTimerCount()).toBe(0);
        done.resolve({ stdout: "", stderr: "", exitCode: 0 });
        await done.promise;
        await Promise.resolve();
        clearBackgroundProcessCleanup(id);
        expect(jest.getTimerCount()).toBe(0);
        expect(
          messages.filter((text) => text.includes("<status>running</status>")),
        ).toHaveLength(mode === "background" || mode === "yield" ? 1 : 0);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test("fails a background process when its output file cannot be written", async () => {
    const result = await bash({
      command: "printf 'start\\n'; sleep 1; printf 'after\\n'; sleep 30",
      description: "Test output write failure",
      run_in_background: true,
    });
    const bashId = result.content[0]?.text.match(/bash_\d+/)?.[0];
    expect(bashId).toBeDefined();

    const processState = backgroundProcesses.get(bashId ?? "");
    expect(processState?.outputFile).toBeDefined();
    fs.rmSync(processState?.outputFile ?? "", { force: true });
    fs.mkdirSync(processState?.outputFile ?? "");

    await new Promise((resolve) => setTimeout(resolve, 1_250));

    expect(backgroundProcesses.get(bashId ?? "")?.status).toBe("failed");
  });

  test("killBackgroundProcess preserves completed-process cleanup behavior", () => {
    let killed = false;
    backgroundProcesses.set("bash_completed", {
      process: {
        kill() {
          killed = true;
        },
      },
      command: "echo done",
      stdout: [],
      stderr: [],
      status: "completed",
      exitCode: 0,
    });

    expect(killBackgroundProcess("bash_completed")).toBe(true);
    expect(killed).toBe(true);
    expect(backgroundProcesses.has("bash_completed")).toBe(false);
  });

  test("refuses to start a new background process after the running cap", async () => {
    __setBackgroundRetentionConfigForTests({ maxRunningProcesses: 1 });

    const first = await bash({
      command: "sleep 10",
      description: "First running process",
      run_in_background: true,
    });
    expect(first.status).toBe("success");

    const second = await bash({
      command: "sleep 10",
      description: "Second running process",
      run_in_background: true,
    });

    expect(second.status).toBe("error");
    expect(second.content[0]?.text).toContain(
      "Too many background processes already running",
    );
  });

  test("background timeout force-kills the whole process tree", async () => {
    const tempDir = fs.mkdtempSync(join(tmpdir(), "letta-bash-tree-"));
    const descendantPath = join(tempDir, "descendant.cjs");
    const launcherPath = join(tempDir, "launcher.cjs");
    fs.writeFileSync(
      descendantPath,
      [
        'process.on("SIGTERM", () => {});',
        "setTimeout(() => process.exit(0), 15000);",
        "setInterval(() => {}, 1000);",
      ].join(""),
    );
    fs.writeFileSync(
      launcherPath,
      [
        'const { spawn } = require("node:child_process");',
        `const descendant = spawn(process.execPath, [${JSON.stringify(descendantPath)}], { stdio: "inherit" });`,
        'process.stdout.write("descendant:" + descendant.pid + "\\n");',
        'process.on("SIGTERM", () => {});',
        "setTimeout(() => process.exit(0), 15000);",
        "setInterval(() => {}, 1000);",
      ].join(""),
    );

    try {
      const result = await bash({
        command: `node ${JSON.stringify(launcherPath)}`,
        description: "Test background process tree timeout",
        run_in_background: true,
        timeout: 1500,
      });
      const bashId = result.content[0]?.text.match(/bash_\d+/)?.[0];
      expect(bashId).toBeDefined();
      if (!bashId) throw new Error("Expected background Bash id");

      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (backgroundProcesses.get(bashId)?.status !== "running") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const processEntry = backgroundProcesses.get(bashId);
      expect(processEntry?.status).toBe("failed");
      expect(processEntry?.stderr?.join("\n")).toContain(
        "Command timed out after 1500ms",
      );
      const descendantPid = Number(
        processEntry?.stdout?.join("\n").match(/descendant:(\d+)/)?.[1],
      );
      expect(descendantPid).toBeGreaterThan(0);
      expect(() => process.kill(descendantPid, 0)).toThrow();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 10_000);
});
