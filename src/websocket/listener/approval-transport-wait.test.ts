import { expect, test } from "bun:test";
import { waitForApprovalTransportOpen } from "./approval-transport-wait";

test("approval transport stops waiting when its deadline expires", async () => {
  const cancellation = AbortSignal.timeout(250);
  const result = await waitForApprovalTransportOpen(
    () => false,
    () => cancellation.aborted,
    5,
  );

  expect(result).toBe("interrupted");
  expect(cancellation.aborted).toBe(false);
});
