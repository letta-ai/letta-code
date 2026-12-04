import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { telemetry } from "@/telemetry";
import {
  resetFailureRateLimitForTest,
  SANDBOX_DISK_FULL,
} from "@/telemetry/sandbox-failure-reporting";
import { trackToolOutcome } from "./tool-outcome-telemetry";

test.each([
  { toolName: "Read", success: true },
  { toolName: "Bash", success: true },
  { toolName: "Bash", success: false },
])(
  "checks disk failure output only when $toolName success is false ($success)",
  ({ toolName, success }) => {
    const statfs = spyOn(fs, "statfsSync").mockReturnValue({
      type: 0,
      bsize: 4096,
      blocks: 100,
      bfree: 4,
      bavail: 4,
      files: 100,
      ffree: 50,
    });
    const trackToolUsage = spyOn(
      telemetry,
      "trackToolUsage",
    ).mockImplementation(() => {});
    const trackError = spyOn(telemetry, "trackError").mockImplementation(
      () => {},
    );
    const flush = spyOn(telemetry, "flush").mockResolvedValue(undefined);

    try {
      const output = "ENOSPC: no space left on device";
      trackToolOutcome(toolName, success, 1, output);

      expect(trackToolUsage).toHaveBeenCalledWith(
        toolName,
        success,
        1,
        output.length,
        undefined,
        undefined,
      );
      if (success) {
        expect(trackError).not.toHaveBeenCalled();
        expect(flush).not.toHaveBeenCalled();
      } else {
        expect(statfs).toHaveBeenCalledTimes(1);
        expect(flush).toHaveBeenCalledTimes(1);
        expect(trackError).toHaveBeenCalledWith(
          SANDBOX_DISK_FULL,
          expect.any(String),
          expect.stringContaining('"disk_used_percent":96'),
          { omitDebugLogTail: true },
        );
      }
    } finally {
      statfs.mockRestore();
      trackToolUsage.mockRestore();
      trackError.mockRestore();
      flush.mockRestore();
      resetFailureRateLimitForTest();
    }
  },
);
