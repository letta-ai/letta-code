import { getBackend } from "@/backend";
import {
  detectSandboxBackend,
  isFsSandboxEnabled,
} from "@/sandbox/availability";
import { getRipgrepPath } from "@/tools/impl/ripgrep-manager";
import { debugWarn } from "@/utils/debug";
import { ensureMemfsSyncedForAgent } from "./memfs-sync";
import { ensureListenerAgentModAdapter } from "./mod-adapter";
import {
  emitDeviceStatusUpdateIfChanged,
  emitMemorySyncWarning,
} from "./protocol-outbound";
import { ensureSecretsHydratedForAgent } from "./secrets-sync";
import { isListenerTransportOpen } from "./transport";
import type { ListenerRuntime } from "./types";

export type ListenerAgentMetadata = {
  name: string | null;
  description: string | null;
  lastRunAt: string | null;
};

export type ListenerWarmupScope = {
  agentId: string | null;
  conversationId: string;
};

function getAgentMetadataPromise(
  listener: ListenerRuntime,
  agentId: string,
): Promise<ListenerAgentMetadata | null> | null {
  return listener.agentMetadataByAgent.get(agentId) ?? null;
}

async function fetchListenerAgentMetadata(
  agentId: string,
): Promise<ListenerAgentMetadata> {
  const agent = await getBackend().retrieveAgent(agentId);

  return {
    name: agent.name ?? null,
    description: agent.description ?? null,
    lastRunAt:
      (agent as { last_run_completion?: string | null }).last_run_completion ??
      null,
  };
}

type ListenerWarmupDeps = {
  ensureMemfsSyncedForAgent: typeof ensureMemfsSyncedForAgent;
  ensureSecretsHydratedForAgent: typeof ensureSecretsHydratedForAgent;
  fetchListenerAgentMetadata: typeof fetchListenerAgentMetadata;
};

const defaultWarmupDeps: ListenerWarmupDeps = {
  ensureMemfsSyncedForAgent,
  ensureSecretsHydratedForAgent,
  fetchListenerAgentMetadata,
};

let warmupDeps: ListenerWarmupDeps = defaultWarmupDeps;

export async function ensureListenerWarmStateForTurn(
  listener: ListenerRuntime,
  scope: ListenerWarmupScope,
): Promise<ListenerAgentMetadata | null> {
  const { agentId } = scope;
  if (!agentId) {
    return null;
  }

  const agentMetadataPromise =
    getAgentMetadataPromise(listener, agentId) ??
    (async () => {
      try {
        return await warmupDeps.fetchListenerAgentMetadata(agentId);
      } catch (error) {
        debugWarn(
          "listener-warmup",
          `Failed to fetch agent metadata for agent ${agentId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        listener.agentMetadataByAgent.delete(agentId);
        return null;
      }
    })();

  if (!listener.agentMetadataByAgent.has(agentId)) {
    listener.agentMetadataByAgent.set(agentId, agentMetadataPromise);
  }

  try {
    void warmupDeps.ensureMemfsSyncedForAgent(listener, agentId, (message) =>
      emitMemorySyncWarning(listener, agentId, scope.conversationId, message),
    );
    await Promise.all([
      warmupDeps.ensureSecretsHydratedForAgent(listener, agentId),
      agentMetadataPromise,
    ]);
    const agentModAdapter = await ensureListenerAgentModAdapter(
      listener,
      agentId,
    );
    const transport = listener.transport ?? listener.socket;
    if (agentModAdapter && transport && isListenerTransportOpen(transport)) {
      emitDeviceStatusUpdateIfChanged(transport, listener, {
        agent_id: agentId,
        conversation_id: scope.conversationId,
      });
    }
  } catch (error) {
    debugWarn(
      "listener-warmup",
      `Listener warmup failed for agent ${agentId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return agentMetadataPromise;
}

let warmedToolProbes = false;

export function scheduleListenerWarmupsAfterSync(
  listener: ListenerRuntime,
  scope: Partial<ListenerWarmupScope> & {
    agent_id?: string | null;
    conversation_id?: string | null;
  },
): void {
  const agentId = scope.agentId ?? scope.agent_id ?? null;
  const conversationId = scope.conversationId ?? scope.conversation_id ?? null;
  if (!agentId) {
    return;
  }

  if (!warmedToolProbes) {
    warmedToolProbes = true;
    const probes = [
      getRipgrepPath(),
      isFsSandboxEnabled() && detectSandboxBackend(),
    ];
    void Promise.all(probes).catch((error) =>
      debugWarn("listener-warmup", String(error)),
    );
  }
  void ensureListenerWarmStateForTurn(listener, {
    agentId,
    conversationId: conversationId ?? "default",
  }).catch((error) => {
    debugWarn(
      "listener-warmup",
      `Background listener warmup failed for agent ${agentId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
}

export function clearListenerWarmState(listener: ListenerRuntime): void {
  listener.agentMetadataByAgent.clear();
}

export const __listenerWarmupTestUtils = {
  setWarmupDepsForTests(overrides: Partial<ListenerWarmupDeps>): void {
    warmupDeps = { ...defaultWarmupDeps, ...overrides };
  },
  resetWarmupDepsForTests(): void {
    warmupDeps = defaultWarmupDeps;
  },
};
