import { clearMcpOriginatorTokens } from "@/agent/mcp-originator-tokens";
import { telemetry } from "@/telemetry";
import { retireFiniteMonitors } from "@/tools/impl/monitor";
import { closeInputJournal } from "@/websocket/listener/state/input-journal-runtime";
import { rejectPendingApprovalResolvers } from "./approval";
import { disposeBrowserDeviceMcpOAuthOperationsForRuntime } from "./commands/browser-device-mcp-oauth";
import { closeListenerRuntimeConnections } from "./connection-lifecycle";
import { clearPreparedTerminalPromotionTimers } from "./conversation-runtime";
import { rejectPendingExternalToolCalls } from "./external-tools";
import { disposeListenerModAdapter } from "./mod-adapter";
import { invalidateProcessServices } from "./process-services";
import { revokeRecoveryClaims } from "./recovery-ownership";
import {
  clearConversationRuntimeState,
  getConversationRuntimeKey,
} from "./runtime";
import { notifyStreamObserversRuntimeStopped } from "./stream-observers";
import type { ListenerRuntime } from "./types";
import { clearListenerWarmState } from "./warmup";
import { stopAllWorktreeWatchers } from "./worktree-watcher";

export function stopRuntime(
  runtime: ListenerRuntime,
  suppressCallbacks: boolean,
): void {
  runtime.intentionallyClosed = true;
  if (runtime.previousTelemetrySurface !== undefined) {
    telemetry.setSurface(runtime.previousTelemetrySurface);
    delete runtime.previousTelemetrySurface;
  }
  closeInputJournal(runtime);
  clearMcpOriginatorTokens();
  disposeBrowserDeviceMcpOAuthOperationsForRuntime(runtime);
  clearPreparedTerminalPromotionTimers(runtime);
  revokeRecoveryClaims(runtime);
  notifyStreamObserversRuntimeStopped(runtime);
  disposeListenerModAdapter(runtime);
  rejectPendingExternalToolCalls(runtime, "Listener runtime stopped");
  invalidateProcessServices(runtime);
  retireFiniteMonitors((agentId, conversationId) =>
    runtime.conversationRuntimes.has(
      getConversationRuntimeKey(agentId, conversationId),
    ),
  );
  for (const conversationRuntime of runtime.conversationRuntimes.values()) {
    rejectPendingApprovalResolvers(
      conversationRuntime,
      "Listener runtime stopped",
    );
    clearConversationRuntimeState(conversationRuntime);
    conversationRuntime.queuedMessagesByItemId.clear();
    conversationRuntime.queueRuntime?.clear("shutdown");
  }
  runtime.conversationRuntimes.clear();
  closeListenerRuntimeConnections(runtime, suppressCallbacks);
  runtime.processServicesReady = null;
  runtime.processServicesReadyGeneration = null;
  clearListenerWarmState(runtime);
  runtime.reminderStateByConversation.clear();
  runtime.skillSourcesByConversation.clear();
  runtime.contextTrackerByConversation.clear();
  runtime.systemPromptRecompileByConversation.clear();
  runtime.queuedSystemPromptRecompileByConversation.clear();
  stopAllWorktreeWatchers(runtime);
}
