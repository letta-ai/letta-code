import { join } from "node:path";
import {
  getSubagents,
  subscribe as subscribeToSubagentState,
  subscribeToStreamEvents as subscribeToSubagentStreamEvents,
} from "@/agent/subagent-state";
import { getBackend } from "@/backend";
import { stopScheduler as stopCronScheduler } from "@/cron/scheduler";
import {
  deliverDiskSpaceReminder,
  watchSandboxDiskSpace,
} from "@/reminders/disk-space";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { subscribeToBackgroundProcessState } from "@/tools/impl/process_manager";
import { debugWarn } from "@/utils/debug";
import { setMessageQueueAdder } from "@/utils/message-queue-bridge";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { TO_SUBSCRIBERS } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  emitDeviceStatusIfOpen,
  emitProtocolV2Message,
  emitStreamDelta,
  emitSubagentStateUpdate,
} from "./protocol-outbound";
import { scheduleQueuePump } from "./queue";
import {
  clearRuntimeTimers,
  evictConversationRuntimeIfIdle,
  getActiveRuntime,
  getConversationRuntime,
  getConversationRuntimeKey,
  isConversationDeleting,
  isSidebandOnlyScope,
  withNotificationConversation,
} from "./runtime";
import { clearSubagentSnapshotCache } from "./subagent-state-cache";
import { isRuntimeTeleportPending } from "./teleport";
import type { ListenerTransport } from "./transport";
import { isListenerTransportOpen } from "./transport";
import type {
  ConversationRuntime,
  ListenerRuntime,
  ProcessQueuedTurn,
  StartListenerOptions,
} from "./types";

export function installProcessEventRouting(params: {
  runtime: ListenerRuntime;
  processTransport: ListenerTransport;
  opts: StartListenerOptions;
  processQueuedTurn: ProcessQueuedTurn;
}): void {
  const { runtime, processTransport, opts, processQueuedTurn } = params;
  runtime._unsubscribeSubagentState?.();
  const emitSubagentState = (
    scope?: { agent_id: string | null; conversation_id: string },
    options?: { onlyIfChanged?: boolean },
  ) => {
    const transport = runtime.transport ?? runtime.socket;
    if (!transport || !isListenerTransportOpen(transport)) {
      clearSubagentSnapshotCache(runtime);
      return;
    }
    emitSubagentStateUpdate(transport, runtime, scope, TO_SUBSCRIBERS, options);
  };
  type SnapshotScope = { agent_id: string | null; conversation_id: string };
  let previousOwnerScopes = new Map<string, SnapshotScope>();
  runtime._unsubscribeSubagentState = subscribeToSubagentState(() => {
    const ownerScopes = new Map<string, SnapshotScope>();
    for (const subagent of getSubagents()) {
      if (!subagent.parentAgentId) continue;
      const scope = {
        agent_id: subagent.parentAgentId,
        conversation_id: subagent.parentConversationId ?? "default",
      };
      ownerScopes.set(JSON.stringify(scope), scope);
    }
    const scopes = new Map([...previousOwnerScopes, ...ownerScopes]);
    previousOwnerScopes = ownerScopes;
    for (const conversationRuntime of runtime.conversationRuntimes.values()) {
      const scope = {
        agent_id: conversationRuntime.agentId,
        conversation_id: conversationRuntime.conversationId,
      };
      scopes.set(JSON.stringify(scope), scope);
    }
    if (scopes.size === 0) {
      emitSubagentState();
      return;
    }
    for (const scope of scopes.values()) {
      emitSubagentState(scope, { onlyIfChanged: true });
    }
  });

  runtime._unsubscribeSubagentStreamEvents?.();
  runtime._unsubscribeSubagentStreamEvents = subscribeToSubagentStreamEvents(
    (subagentId, event) => {
      if (!isListenerTransportOpen(processTransport)) return;
      const subagent = getSubagents().find((entry) => entry.id === subagentId);
      if (event.type === "memory_updated") {
        if (subagent?.parentAgentId) {
          emitProtocolV2Message(
            processTransport,
            runtime,
            event,
            {
              agent_id: subagent.parentAgentId,
              conversation_id: subagent.parentConversationId ?? "default",
            },
            TO_SUBSCRIBERS,
          );
        }
        return;
      }
      if (subagent?.silent === true) return;

      emitStreamDelta(
        processTransport,
        runtime,
        event as unknown as import("@/types/protocol_v2").StreamDelta,
        subagent?.parentAgentId
          ? {
              agent_id: subagent.parentAgentId,
              conversation_id: subagent.parentConversationId ?? "default",
            }
          : undefined,
        subagentId,
      );
    },
  );

  runtime._unsubscribeBackgroundProcessState?.();
  runtime._unsubscribeBackgroundProcessState =
    subscribeToBackgroundProcessState((scope) => {
      if (scope) {
        emitDeviceStatusIfOpen(runtime, {
          agent_id: scope.agentId,
          conversation_id: scope.conversationId,
        });
        const conversationRuntime = getConversationRuntime(
          runtime,
          scope.agentId,
          scope.conversationId,
        );
        if (conversationRuntime) {
          evictConversationRuntimeIfIdle(conversationRuntime);
        }
        return;
      }
      if (runtime.conversationRuntimes.size === 0) {
        emitDeviceStatusIfOpen(runtime);
        return;
      }
      for (const conversationRuntime of runtime.conversationRuntimes.values()) {
        emitDeviceStatusIfOpen(runtime, {
          agent_id: conversationRuntime.agentId,
          conversation_id: conversationRuntime.conversationId,
        });
      }
    });

  const routingSubscription = runtime._unsubscribeBackgroundProcessState;
  setMessageQueueAdder((queuedMessage) => {
    if (!queuedMessage.agentId || !queuedMessage.conversationId) return;
    const { agentId, conversationId } = queuedMessage;
    const key = getConversationRuntimeKey(agentId, conversationId);
    const canDeliver = () =>
      !isConversationDeleting(conversationId) &&
      !isSidebandOnlyScope(runtime, key) &&
      !isRuntimeTeleportPending(runtime, agentId, conversationId);
    if (!canDeliver()) return;
    const deliver = () => {
      const targetRuntime = getOrCreateScopedRuntime(
        runtime,
        agentId,
        conversationId,
      );
      if (!targetRuntime?.queueRuntime) return;

      targetRuntime.queueRuntime.enqueue({
        kind: "task_notification",
        source: "task_notification",
        text: queuedMessage.text,
        content: queuedMessage.content,
        actingUserId: queuedMessage.actingUserId,
        clientMessageIds: queuedMessage.clientMessageIds,
        agentId,
        conversationId,
      } as Omit<
        import("@/queue/queue-runtime").TaskNotificationQueueItem,
        "id" | "enqueuedAt"
      >);
      scheduleQueuePump(
        targetRuntime,
        processTransport,
        opts,
        processQueuedTurn,
      );
    };
    if (conversationId === "default" || runtime.conversationRuntimes.has(key)) {
      deliver();
      return;
    }
    void withNotificationConversation(
      conversationId,
      async () => {
        const backend = getBackend();
        if (backend.hasLocalConversation)
          return backend.hasLocalConversation(conversationId);
        return (
          (await backend.retrieveConversation(conversationId)).id ===
          conversationId
        );
      },
      () => {
        if (
          runtime === getActiveRuntime() &&
          !runtime.intentionallyClosed &&
          routingSubscription === runtime._unsubscribeBackgroundProcessState &&
          canDeliver()
        )
          deliver();
      },
    ).catch((error) => {
      if ((error as { status?: number } | null)?.status !== 404)
        debugWarn(
          "listener",
          "Failed to deliver background notification",
          error,
        );
    });
  });

  runtime._stopDiskSpaceWatch?.();
  runtime._stopDiskSpaceWatch = watchSandboxDiskSpace(
    getCurrentWorkingDirectory,
    (text) => deliverSandboxDiskAlert(runtime, text),
    { reserveDirectory: join(resolveGlobalConfigDir(), "state") },
  );
}

export function deliverSandboxDiskAlert(
  runtime: ListenerRuntime,
  text: string,
): void {
  const target = getMostRecentlyActiveConversation(runtime);
  deliverDiskSpaceReminder(
    text,
    target?.agentId
      ? { agentId: target.agentId, conversationId: target.conversationId }
      : undefined,
  );
}

function getMostRecentlyActiveConversation(
  runtime: ListenerRuntime,
): ConversationRuntime | null {
  let latest: ConversationRuntime | null = null;
  let latestAt = -1;
  for (const conversationRuntime of runtime.conversationRuntimes.values()) {
    if (
      !conversationRuntime.agentId ||
      isSidebandOnlyScope(runtime, conversationRuntime.key)
    )
      continue;
    const activeAt = conversationRuntime.isProcessing
      ? Number.POSITIVE_INFINITY
      : (conversationRuntime.contextTracker.contextTokensHistory.at(-1)
          ?.timestamp ?? 0);
    if (activeAt > latestAt) {
      latest = conversationRuntime;
      latestAt = activeAt;
    }
  }
  return latest;
}

export function clearProcessServices(runtime: ListenerRuntime): void {
  runtime._unsubscribeSubagentState?.();
  runtime._unsubscribeSubagentState = undefined;
  runtime._unsubscribeSubagentStreamEvents?.();
  runtime._unsubscribeSubagentStreamEvents = undefined;
  runtime._unsubscribeBackgroundProcessState?.();
  runtime._unsubscribeBackgroundProcessState = undefined;
  runtime._stopDiskSpaceWatch?.();
  runtime._stopDiskSpaceWatch = undefined;
  setMessageQueueAdder(null);
  stopCronScheduler();
  clearRuntimeTimers(runtime);
  runtime.processServicesStarted = false;
}

export function invalidateProcessServices(runtime: ListenerRuntime): void {
  runtime.processServicesGeneration += 1;
  clearProcessServices(runtime);
}

export async function waitForProcessServicesSlot(
  runtime: ListenerRuntime,
  connectionId: string,
): Promise<boolean> {
  const initiatingConnection = runtime.connections.get(connectionId);
  const canInitiate = () =>
    !initiatingConnection ||
    (runtime.connections.get(connectionId) === initiatingConnection &&
      !initiatingConnection.cancellation.signal.aborted);

  while (runtime.processServicesReady) {
    const pending = runtime.processServicesReady;
    const pendingGeneration = runtime.processServicesReadyGeneration;
    try {
      await pending;
    } catch (error) {
      if (pendingGeneration === runtime.processServicesGeneration) throw error;
    }
    if (runtime.processServicesStarted) return false;
    if (
      runtime !== getActiveRuntime() ||
      runtime.intentionallyClosed ||
      !canInitiate()
    ) {
      return false;
    }
  }
  return canInitiate();
}
