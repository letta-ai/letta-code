import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { telemetry } from "./index";
import {
  classifyWorkerFailure,
  EXTERNAL_WORKER_TURN_FAILED,
  reportDiskCleanupIneffective,
  reportDiskFullIfDetected,
  reportExternalWorkerTurnFailure,
  resetFailureRateLimitForTest,
  SANDBOX_DISK_FULL,
} from "./sandbox-failure-reporting";

describe("sandbox failure reporting", () => {
  let trackError: ReturnType<typeof spyOn>;
  beforeEach(() => {
    resetFailureRateLimitForTest();
    trackError = spyOn(telemetry, "trackError").mockImplementation(() => {});
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
  });
  afterEach(() => {
    (
      telemetry.trackError as unknown as { mockRestore: () => void }
    ).mockRestore();
    (telemetry.flush as unknown as { mockRestore: () => void }).mockRestore();
  });

  function reportedContext(call = 0): Record<string, unknown> {
    return JSON.parse(trackError.mock.calls[call]?.[2] as string);
  }

  test("reports a failed worker turn once per conversation and reason, without the message", () => {
    const failure = {
      harness: "codex",
      error:
        "Codex runtime failed: Broken pipe (os error 32) at /home/me/secret",
      agentId: "agent-1",
      conversationId: "conv-1",
    };
    reportExternalWorkerTurnFailure(failure);
    reportExternalWorkerTurnFailure(failure);
    expect(trackError).toHaveBeenCalledTimes(1);
    expect(trackError.mock.calls[0]?.[0]).toBe(EXTERNAL_WORKER_TURN_FAILED);
    const context = reportedContext();
    expect(context).toMatchObject({
      reason: "broken_pipe",
      harness: "codex",
      agent_id: "agent-1",
      conversation_id: "conv-1",
    });
    expect(JSON.stringify(trackError.mock.calls[0])).not.toContain("secret");

    reportExternalWorkerTurnFailure({ ...failure, conversationId: "conv-2" });
    expect(trackError).toHaveBeenCalledTimes(2);
  });

  test.each([
    { harness: "claude-code", error: "The operation was aborted" },
    { harness: "claude-code", error: "Stopped by parent" },
    {
      harness: "claude-code",
      error: "Claude Code process replaced by a new turn",
    },
    { harness: "codex", error: "Codex turn interrupted" },
  ])("skips intentional worker cancellations ($error)", (failure) => {
    reportExternalWorkerTurnFailure(failure);
    expect(trackError).not.toHaveBeenCalled();
  });

  test("classifies common worker deaths", () => {
    expect(classifyWorkerFailure("write EPIPE")).toBe("broken_pipe");
    expect(classifyWorkerFailure("ENOSPC: no space left on device")).toBe(
      "disk_full",
    );
    expect(
      classifyWorkerFailure(
        "Claude Code exited before a final result with 137",
      ),
    ).toBe("exited");
  });

  test("reports disk-full only when the disk really is nearly full", () => {
    const output = "npm ERR! code ENOSPC\nnpm ERR! no space left on device";
    reportDiskFullIfDetected({
      toolName: "Bash",
      output,
      conversationId: "conv-1",
      readSize: () => ({ disk_used_percent: 40, disk_total_gb: 10 }),
    });
    expect(trackError).not.toHaveBeenCalled();

    reportDiskFullIfDetected({
      toolName: "Bash",
      output,
      conversationId: "conv-1",
      readSize: () => ({ disk_used_percent: 99, disk_total_gb: 10 }),
    });
    expect(trackError).toHaveBeenCalledTimes(1);
    expect(trackError.mock.calls[0]?.[0]).toBe(SANDBOX_DISK_FULL);
    expect(reportedContext()).toMatchObject({
      tool_name: "Bash",
      conversation_id: "conv-1",
      disk_used_percent: 99,
      disk_total_gb: 10,
    });
    expect(JSON.stringify(trackError.mock.calls[0])).not.toContain("npm ERR");
  });

  test("reports ineffective disk cleanup using the usage measured after the sweep", () => {
    const readSize = spyOn(
      {
        read: (_path?: string) => ({
          disk_total_gb: 20,
          disk_used_percent: 98,
        }),
      },
      "read",
    );
    reportDiskCleanupIneffective({
      usedFraction: 0.756,
      agentId: "agent-1",
      cwd: "/workspace",
      readSize,
    });
    expect(readSize).toHaveBeenCalledWith("/workspace");
    expect(trackError).toHaveBeenCalledTimes(1);
    expect(trackError.mock.calls[0]?.[0]).toBe(SANDBOX_DISK_FULL);
    expect(trackError.mock.calls[0]?.[3]).toEqual({ omitDebugLogTail: true });
    expect(reportedContext()).toMatchObject({
      tool_name: "disk_cleanup",
      agent_id: "agent-1",
      disk_used_percent: 76,
      disk_total_gb: 20,
    });
    expect(telemetry.flush).toHaveBeenCalledTimes(1);
  });

  test("rate limits repeated cleanup reports for ten minutes separately from tool failures", () => {
    const now = spyOn(Date, "now").mockReturnValue(0);
    try {
      const cleanup = { usedFraction: 0.8, readSize: () => ({}) };
      reportDiskCleanupIneffective(cleanup);
      now.mockReturnValue(599_999);
      reportDiskCleanupIneffective({ ...cleanup, agentId: "agent-2" });
      expect(trackError).toHaveBeenCalledTimes(1);

      reportDiskFullIfDetected({
        toolName: "Bash",
        errorCode: "ENOSPC",
        readSize: () => ({}),
      });
      expect(trackError).toHaveBeenCalledTimes(2);
      now.mockReturnValue(600_000);
      reportDiskCleanupIneffective(cleanup);
      expect(trackError).toHaveBeenCalledTimes(3);
      expect(reportedContext(2).tool_name).toBe("disk_cleanup");
    } finally {
      now.mockRestore();
    }
  });

  test("ignores tool output without a disk-full error", () => {
    reportDiskFullIfDetected({
      toolName: "Bash",
      output: "done",
      readSize: () => ({ disk_used_percent: 99 }),
    });
    expect(trackError).not.toHaveBeenCalled();
  });
});
