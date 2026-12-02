export type ApprovalTransportOpenResult = "open" | "interrupted";

export type WaitForApprovalTransportOpen = (
  isDeliveryReady: () => boolean,
  shouldInterrupt: () => boolean,
  timeoutMs?: number,
) => Promise<ApprovalTransportOpenResult>;

const APPROVAL_TRANSPORT_REOPEN_POLL_MS = 50;

export async function waitForApprovalTransportOpen(
  isDeliveryReady: () => boolean,
  shouldInterrupt: () => boolean,
  timeoutMs = 60_000,
): Promise<ApprovalTransportOpenResult> {
  if (isDeliveryReady()) return "open";
  const deadline = performance.now() + timeoutMs;
  while (!shouldInterrupt()) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) break;
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(remainingMs, APPROVAL_TRANSPORT_REOPEN_POLL_MS),
      ),
    );
    if (shouldInterrupt() || performance.now() >= deadline) break;
    if (isDeliveryReady()) return "open";
  }
  return "interrupted";
}
