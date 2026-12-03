import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { win32 } from "node:path";
import { holdProcessDeadline } from "@/test-utils/process-deadline";
import { execBounded, terminateWindowsProcessTree } from "./bounded-process";

test.each(["error", "timeout"])(
  "a taskkill %s falls back to killing the direct child",
  async (failure) => {
    const child = childProcess.spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60_000)"],
      { stdio: "ignore" },
    );
    const reaped = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    const helper = new childProcess.ChildProcess();
    const spawn = childProcess.spawn;
    let helperExit: Promise<void> | undefined;
    const commands: {
      spawn(
        command: string,
        args: string[],
        options: childProcess.SpawnOptions,
      ): childProcess.ChildProcess;
    } = childProcess;
    const launch = spyOn(commands, "spawn").mockImplementation(
      (_command, _args, options) => {
        if (failure === "error") return helper;
        const stalled = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 60_000)"],
          options,
        );
        helperExit = new Promise((resolve) =>
          stalled.once("close", () => resolve()),
        );
        return stalled;
      },
    );
    const deadline = holdProcessDeadline(5000);
    try {
      const stopped = terminateWindowsProcessTree(child);
      const systemRoot =
        process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      expect(launch).toHaveBeenCalledWith(
        win32.join(systemRoot, "System32", "taskkill.exe"),
        ["/pid", String(child.pid), "/t", "/f"],
        expect.objectContaining({
          stdio: "ignore",
          windowsHide: true,
          killSignal: "SIGKILL",
          signal: expect.any(AbortSignal),
        }),
      );
      if (failure === "error")
        helper.emit("error", new Error("taskkill unavailable"));
      else deadline.expire();
      await stopped;
      await reaped;
      await helperExit;
      expect(child.killed).toBe(true);
    } finally {
      deadline.restore();
      launch.mockRestore();
      child.kill("SIGKILL");
      await reaped;
      await helperExit;
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a descendant holding inherited pipes cannot extend the command deadline",
  async () => {
    const timeoutMs = 60_001;
    const deadline = holdProcessDeadline(timeoutMs);
    const launch = spyOn(childProcess, "spawn");
    const ready = Promise.withResolvers<number>();
    const program = `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { detached: true, stdio: "inherit" });
    child.unref();
    console.log(child.pid);
  `;
    const pending = execBounded(process.execPath, ["-e", program], {
      cwd: process.cwd(),
      timeoutMs,
      onStdout(data) {
        ready.resolve(Number(data.trim()));
        return true;
      },
    });
    const [invocation] = launch.mock.results;
    const child = invocation?.value as childProcess.ChildProcess;
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    let descendant: number | undefined;
    try {
      descendant = await ready.promise;
      await exited;
      deadline.expire();
      const outcome = await Promise.race([
        pending.catch((error: NodeJS.ErrnoException) => error.code),
        new Promise((resolve) =>
          setImmediate(() => resolve("waiting on inherited pipes")),
        ),
      ]);
      expect(outcome).toBe("ETIMEDOUT");
      expect(process.kill(descendant, 0)).toBe(true);
      expect(child.stdout?.destroyed).toBe(true);
      expect(child.stderr?.destroyed).toBe(true);
    } finally {
      deadline.restore();
      launch.mockRestore();
      if (descendant) {
        try {
          process.kill(descendant, "SIGKILL");
        } catch {}
      }
      await pending.catch(() => {});
    }
  },
  30_000,
);
