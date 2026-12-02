import { afterEach, describe, expect, test } from "bun:test";
import {
  __testOverridePidReuseProbe,
  __testOverrideReadProcessIdentity,
  captureProcessIdentity,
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
