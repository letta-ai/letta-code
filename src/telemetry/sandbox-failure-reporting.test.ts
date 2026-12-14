import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { telemetry } from "./index";
import {
  reportDiskCleanupIneffective,
  reportDiskFullIfDetected,
  reportExternalWorkerTurnFailure,
  reportFilesystemDiskFull,
  resetFailureRateLimitForTest,
  scrubErrorSnippet,
} from "./sandbox-failure-reporting";

describe("sandbox failure reporting", () => {
  let previousManagedCloudRuntime: string | undefined;
  let trackError: ReturnType<typeof spyOn<typeof telemetry, "trackError">>;
  beforeEach(() => {
    previousManagedCloudRuntime = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    resetFailureRateLimitForTest();
    trackError = spyOn(telemetry, "trackError").mockImplementation(() => {});
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (previousManagedCloudRuntime === undefined) {
      delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    } else {
      process.env.LETTA_MANAGED_CLOUD_RUNTIME = previousManagedCloudRuntime;
    }
    resetFailureRateLimitForTest();
    trackError.mockRestore();
    (telemetry.flush as unknown as { mockRestore: () => void }).mockRestore();
  });

  function reportedContext(call = 0): Record<string, unknown> {
    return JSON.parse(trackError.mock.calls[call]?.[2] as string);
  }

  function reportDiskFullErrors(): void {
    reportDiskFullIfDetected({
      toolName: "write",
      output: "No space left on device",
      conversationId: "tool-conversation",
      readSize: () => ({ disk_used_percent: 99 }),
    });
    reportFilesystemDiskFull(
      Object.assign(new Error("No space left on device"), { code: "ENOSPC" }),
      { agentId: "agent", conversationId: "filesystem-conversation" },
      "listener_input_ledger",
    );
    reportDiskCleanupIneffective({
      usedFraction: 0.98,
      readSize: () => ({ disk_total_gb: 20 }),
    });
  }

  test.each([undefined, "0"])(
    "suppresses disk-full errors when the managed runtime flag is %p",
    (value) => {
      if (value === undefined) {
        delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
      } else {
        process.env.LETTA_MANAGED_CLOUD_RUNTIME = value;
      }
      reportDiskFullErrors();
      expect(trackError).not.toHaveBeenCalled();
    },
  );

  test("reports disk-full errors in the managed cloud runtime", () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    const previous = process.env;
    try {
      process.env = {
        ...previous,
        LETTA_SANDBOX_ID: "sandbox-123",
        LETTA_SANDBOX_SCOPE: "shared",
      };
      reportDiskFullErrors();
    } finally {
      process.env = previous;
    }
    for (const call of [0, 1, 2]) {
      expect(reportedContext(call)).toMatchObject({
        sandbox_id: "sandbox-123",
        sandbox_scope: "shared",
      });
    }
    expect(trackError.mock.calls.map(([type]) => type)).toEqual([
      "sandbox_disk_full",
      "sandbox_disk_full",
      "sandbox_disk_full",
    ]);
    expect(reportedContext(0)).toMatchObject({
      reason: "disk_full",
      tool_name: "write",
      disk_used_percent: 99,
    });
    expect(reportedContext(1)).toMatchObject({
      reason: "disk_full",
      tool_name: "listener_input_ledger",
      conversation_id: "filesystem-conversation",
    });
    expect(reportedContext(2)).toMatchObject({
      tool_name: "disk_cleanup",
      disk_used_percent: 98,
    });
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
});
