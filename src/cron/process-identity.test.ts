import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  __testOverridePidReuseProbe,
  __testOverrideReadProcessIdentity,
  captureProcessIdentity,
  cronOwnerAlive,
  isProcessAlive,
} from "@/cron/process-identity";

afterEach(() => {
  __testOverridePidReuseProbe(null);
  __testOverrideReadProcessIdentity(null);
});

describe("cron process identity", () => {
  test("detects same-boot pid reuse off linux via recorded process start time", () => {
    __testOverrideReadProcessIdentity(() => null);
    __testOverridePidReuseProbe({
      platform: "darwin",
      getProcessStartTime: () => "Tue Dec  1 21:00:00 2026",
    });

    const captured = captureProcessIdentity(process.pid);
    expect(captured.started).toBe("Tue Dec  1 21:00:00 2026");
    expect(isProcessAlive(process.pid, captured)).toBe(true);
    expect(
      isProcessAlive(process.pid, {
        ...captured,
        started: "Mon Jan  1 00:00:00 1970",
      }),
    ).toBe(false);
  });

  test("fails closed when process start time lookup returns null", () => {
    __testOverrideReadProcessIdentity(() => null);
    __testOverridePidReuseProbe({
      platform: "darwin",
      getProcessStartTime: () => null,
    });

    expect(
      isProcessAlive(process.pid, {
        started: "Mon Jan  1 00:00:00 1970",
      }),
    ).toBe(true);
  });

  test("rejects non-positive pids and fails closed on non-ESRCH kill errors", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);

    const originalKill = process.kill;
    process.kill = (() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    }) as typeof process.kill;
    try {
      expect(isProcessAlive(process.pid)).toBe(true);
    } finally {
      process.kill = originalKill;
    }
  });
});

test.skipIf(process.platform !== "linux")(
  "an unreaped Linux zombie cannot retain a cron lock or lease",
  async () => {
    const parent = spawn(
      "python3",
      [
        "-c",
        `
import os, sys
pid = os.fork()
if pid == 0:
    os._exit(0)
os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
print(pid, flush=True)
sys.stdin.read(1)
os.waitpid(pid, 0)
`,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const exited = once(parent, "exit");
    try {
      const [ready] = await once(parent.stdout, "data");
      const pid = Number(ready.toString());
      const owner = { pid, ...captureProcessIdentity(pid) };
      expect(owner.process_start_ticks).toBeTruthy();
      expect(isProcessAlive(pid, owner)).toBe(false);
      expect(await cronOwnerAlive(owner)).toBe(false);
      expect(await cronOwnerAlive({ pid })).toBe(false);
    } finally {
      parent.stdin.end();
      await exited;
    }
  },
  30_000,
);
