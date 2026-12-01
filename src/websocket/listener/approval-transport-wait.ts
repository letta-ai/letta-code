import { isListenerTransportOpen, type ListenerTransport } from "./transport";
import type { ConversationRuntime, ListenerConnectionState } from "./types";

export function isApprovalDeliveryReady(
  runtime: ConversationRuntime,
  socket: ListenerTransport,
  originConnectionId: string | undefined,
  originConnectionCanResume: boolean,
  scopedSubscribers: ListenerConnectionState[],
  getDeliveryOwnerId: () => string | null,
): boolean {
  const listener = runtime.listener;
  if (
    originConnectionCanResume === false &&
    socket === listener.processTransport
  )
    return scopedSubscribers.length > 0;
  const deliveryOwnerId = runtime.activeConnectionId ?? originConnectionId;
  if (deliveryOwnerId) {
    if (!listener.connections.has(deliveryOwnerId))
      return scopedSubscribers.length > 0 && getDeliveryOwnerId() !== null;
    return scopedSubscribers.some(
      (connection) => connection.id === deliveryOwnerId,
    );
  }
  return scopedSubscribers.length > 0 || isListenerTransportOpen(socket);
}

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
