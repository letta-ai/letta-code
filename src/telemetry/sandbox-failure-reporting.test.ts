import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { telemetry } from "./index";
import {
  reportExternalWorkerTurnFailure,
  resetFailureRateLimitForTest,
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
