import { runPostTurnMemorySyncBounded } from "@/agent/memory-post-turn-sync";
import { settingsManager } from "@/settings-manager";
import { isMemoryUnavailable } from "@/utils/memory-access";
import { releaseChannelRuntimeToolsForTurn } from "./channel-runtime-tools";
import { TO_SUBSCRIBERS } from "./connection";
import {
  persistPermissionModeMapForRuntime,
  pruneConversationPermissionModeStateIfDefault,
} from "./permission-mode";
import {
  emitDeviceStatusIfOpen,
  emitProtocolV2Message,
  emitStatusDelta,
} from "./protocol-outbound";
import { isListenerTransportOpen } from "./transport";
import type { ConversationRuntime } from "./types";

export async function runListenerTurnCleanup(params: {
  runtime: ConversationRuntime;
  agentId?: string | null;
  normalizedAgentId: string | null;
  conversationId: string;
  finalized: boolean;
}): Promise<void> {
  const { runtime, agentId, normalizedAgentId, conversationId, finalized } =
    params;

  if (runtime.transientChannelRuntimeTools) {
    if (agentId) {
      await releaseChannelRuntimeToolsForTurn(runtime.listener, {
        agent_id: agentId,
        conversation_id: conversationId,
      });
    }
    runtime.transientChannelRuntimeTools = false;
  }

  if (!finalized) return;

  pruneConversationPermissionModeStateIfDefault(
    runtime.listener,
    normalizedAgentId,
    conversationId,
  );
  persistPermissionModeMapForRuntime(runtime.listener);
  emitDeviceStatusIfOpen(runtime, {
    agent_id: agentId ?? null,
    conversation_id: conversationId,
  });

  if (agentId) {
    await runPostTurnMemorySyncBounded({
      conversationId,
      agentId,
      isEnabled: (id) =>
        !isMemoryUnavailable(id) && settingsManager.isMemfsEnabled(id),
      debugLabel: "Post-turn listener memory sync",
      includeBlockedWarnings: true,
      emitWarning: (message) => {
        const transport = runtime.listener.transport ?? runtime.listener.socket;
        if (!transport || !isListenerTransportOpen(transport)) return false;
        const delivery = emitStatusDelta(transport, runtime, {
          message,
          level: "warning",
          disconnectOnOverflow: false,
          agentId,
          conversationId,
        });
        const accepted = delivery.receipts.filter(
          (receipt) => receipt.accepted,
        );
        if (!accepted.length) return false;
        if (accepted.some((receipt) => receipt.sent)) return true;
        return {
          delivered: Promise.all(
            accepted.map((receipt) => receipt.settlement),
          ).then((results) => results.includes("sent")),
        };
      },
      onMemoryPushed: () => {
        const transport = runtime.listener.transport ?? runtime.listener.socket;
        if (!transport || !isListenerTransportOpen(transport)) return;
        emitProtocolV2Message(
          transport,
          runtime,
          {
            type: "memory_updated",
            affected_paths: ["*"],
            timestamp: Date.now(),
          },
          { agent_id: agentId, conversation_id: conversationId },
          TO_SUBSCRIBERS,
        );
      },
    });
  }
}
