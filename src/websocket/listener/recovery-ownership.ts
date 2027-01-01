import { getAgentRuntimeStatus } from "@/backend/api/agents";
import { debugWarn } from "@/utils/debug";
import {
  isInboundTeleportExpected,
  isRuntimeTeleportPending,
} from "./teleport";
import type { ConversationRuntime, ListenerConnectionState } from "./types";
export function isSyncRecoveryCurrent(
  listener: ConversationRuntime["listener"],
  connection: ListenerConnectionState,
  generation: string,
): boolean {
  return (
    !listener.intentionallyClosed &&
    listener.connectionId === connection.id &&
    listener.connectionGeneration === generation &&
    listener.connections.get(connection.id) === connection &&
    !connection.cancellation.signal.aborted
  );
}
export function hasRecoveryHandoff(runtime: ConversationRuntime): boolean {
  return (
    isInboundTeleportExpected(runtime) ||
    isRuntimeTeleportPending(
      runtime.listener,
      runtime.agentId,
      runtime.conversationId,
    )
  );
}

export type RecoveryEligibility = "owned" | "conflict" | "unavailable";

export async function getRecoveryEligibility(
  runtime: ConversationRuntime,
  readStatus = getAgentRuntimeStatus,
): Promise<RecoveryEligibility> {
  if (hasRecoveryHandoff(runtime)) return "conflict";
  const connectionId = runtime.listener.connectionId;
  if (!connectionId?.startsWith("conn-")) {
    return "owned";
  }
  if (!runtime.agentId) return "owned";
  try {
    const snapshot = await readStatus(
      runtime.agentId,
      [runtime.conversationId],
      AbortSignal.timeout(5_000),
    );
    if (
      hasRecoveryHandoff(runtime) ||
      runtime.listener.connectionId !== connectionId
    )
      return "conflict";
    const status = snapshot.statuses.find(
      (entry) => entry.conversation_id === runtime.conversationId,
    );
    if (
      !status ||
      status.has_conflicting_listeners ||
      (runtime.turnLifecycle.kind === "recovering" &&
        status.active_run_ids?.length)
    )
      return "conflict";
    if (status.active_harness)
      return status.active_harness.connection_id === connectionId
        ? "owned"
        : "conflict";
    return status.state === "IDLE" ? "owned" : "conflict";
  } catch (error) {
    debugWarn(
      "recovery",
      "Could not verify conversation recovery ownership",
      error,
    );
    return "unavailable";
  }
}

export async function canRecoverConversation(
  runtime: ConversationRuntime,
  readStatus = getAgentRuntimeStatus,
): Promise<boolean> {
  return (await getRecoveryEligibility(runtime, readStatus)) === "owned";
}
