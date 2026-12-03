import { describe, expect, test } from "bun:test";
import { turnFailureCode } from "./codex-app-server-payloads";

describe("turnFailureCode", () => {
  test.each([
    [{ codexErrorInfo: "usageLimitExceeded" }, [], "usageLimitExceeded"],
    [
      {
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
      },
      [],
      "responseStreamDisconnected:502",
    ],
    [
      { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } },
      [],
      "httpConnectionFailed",
    ],
    [
      { message: "no info" },
      [{ codexErrorInfo: "sandboxError" }],
      "sandboxError",
    ],
    [undefined, [{ message: "no info" }], undefined],
    [{ codexErrorInfo: {} }, [], undefined],
  ])("reads %p", (turnError, notifications, expected) => {
    expect(
      turnFailureCode(
        turnError as Record<string, unknown> | undefined,
        notifications as Array<Record<string, unknown>>,
      ),
    ).toBe(expected);
  });
});
