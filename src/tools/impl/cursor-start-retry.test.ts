import { expect, test } from "bun:test";
import { retryCursorStart } from "./cursor-start-retry";

const rejection = new Error(
  'AI Model Not Found Model name is not valid: "claude-haiku-5-5"',
);

test("never replays after tools execute or cancellation", async () => {
  let calls = 0;
  await expect(
    retryCursorStart(
      async () => {
        calls++;
        throw rejection;
      },
      () => false,
    ),
  ).rejects.toBe(rejection);
  expect(calls).toBe(1);
  let allowed = true;
  await expect(
    retryCursorStart(
      async () => {
        calls++;
        throw rejection;
      },
      () => allowed,
      async () => {
        allowed = false;
      },
    ),
  ).rejects.toBe(rejection);
  expect(calls).toBe(2);
});
