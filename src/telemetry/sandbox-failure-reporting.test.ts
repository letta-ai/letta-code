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
  scrubErrorSnippet,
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

  test("reports a failed worker turn once per conversation and reason, without raw paths", () => {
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

  test("reports the error code and a scrubbed snippet for unclassified failures", () => {
    reportExternalWorkerTurnFailure({
      harness: "codex",
      error:
        "stream error: unexpected status 502 from https://api.example.com/v1/responses?key=abc for user@example.com in /Users/alice/project/src/main.ts",
      errorCode: "responseStreamDisconnected:502",
      conversationId: "conv-1",
    });
    const context = reportedContext();
    expect(context).toMatchObject({
      reason: "unknown",
      error_code: "responseStreamDisconnected:502",
      error_snippet:
        "stream error: unexpected status 502 from <url> for <email> in <path>",
    });
  });

  test("drops error codes that are not short identifiers", () => {
    reportExternalWorkerTurnFailure({
      harness: "codex",
      error: "boom",
      errorCode: "has spaces /home/me",
    });
    expect(reportedContext().error_code).toBeUndefined();
  });

  test.each([
    [
      "Authorization: Bearer abc.def.ghi failed",
      "Authorization: Bearer <redacted> failed",
    ],
    [
      '{"api_key": "sk-live-123"} rejected',
      '{"api_key": "<redacted>"} rejected',
    ],
    ["token=abc123&x failed", "token=<redacted>&x failed"],
    [
      'login failed: password="correct horse battery staple" for admin',
      'login failed: password="<redacted>" for admin',
    ],
    [
      "auth error: secret='two words and an unclosed quote",
      "auth error: secret='<redacted>'",
    ],
    [
      'login failed: password="correct \\"horse battery staple" for admin',
      'login failed: password="<redacted>" for admin',
    ],
    [
      "Authorization: Basic dXNlcjpwYXNz rejected",
      "Authorization: Basic <redacted> rejected",
    ],
    ["failed with sk_test_51HxYzAbCdEfGhIjKlMnOp9", "failed with <redacted>"],
    ["cannot open C:\\Users\\bob\\repo\\a.ts", "cannot open <path>"],
    ["cannot open ~/work/repo and ./src/a.ts", "cannot open <path> and <path>"],
    ["line one\n\n  line two", "line one line two"],
  ])("scrubs %p", (input, expected) => {
    expect(scrubErrorSnippet(input)).toBe(expected);
  });

  test("caps the snippet length and drops empty messages", () => {
    const snippet = scrubErrorSnippet("x ".repeat(500));
    expect(snippet?.length).toBe(160);
    expect(snippet?.endsWith("…")).toBe(true);
    expect(scrubErrorSnippet("   ")).toBeUndefined();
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
