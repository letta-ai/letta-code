import { debugLog, debugWarn } from "@/utils/debug";
import {
  __testSetSecretsMaxAgeMs,
  clearSecretsCache,
  initSecretsFromServer,
  isSecretsCacheFresh,
  readVaultId,
} from "@/utils/secrets-store";
import type { ListenerRuntime } from "./types";

export function __testSetFreshnessMs(ms: number | null): void {
  __testSetSecretsMaxAgeMs(ms);
}

export function invalidateSecretsCacheForAgent(
  listener: ListenerRuntime,
  scopeId: string,
): void {
  const agentId = readVaultId(scopeId);
  clearSecretsCache(agentId);
  listener.secretsHydrationFreshnessByAgent.delete(agentId);
  if (listener.secretsHydrationByAgent.has(agentId)) {
    listener.secretsDirtyAgents.add(agentId);
  }
  debugLog("secrets-sync", `Marked secrets cache dirty for agent ${agentId}`);
}

export type EnsureSecretsHydratedOptions = {
  backgroundIfCached?: boolean;
};

export async function ensureSecretsHydratedForAgent(
  listener: ListenerRuntime,
  scopeId: string,
  options?: EnsureSecretsHydratedOptions,
): Promise<void> {
  const agentId = readVaultId(scopeId);
  while (true) {
    const lastHydrated = listener.secretsHydrationFreshnessByAgent.get(agentId);
    if (lastHydrated !== undefined && isSecretsCacheFresh(agentId)) {
      debugLog(
        "secrets-sync",
        `Secrets cache hit for agent ${agentId} (age ${Date.now() - lastHydrated}ms)`,
      );
      return;
    }

    const canRefreshInBackground =
      options?.backgroundIfCached === true && lastHydrated !== undefined;

    let promise = listener.secretsHydrationByAgent.get(agentId);
    if (!promise) {
      listener.secretsDirtyAgents.delete(agentId);
      promise = initSecretsFromServer(agentId)
        .then(() => {
          if (!listener.secretsDirtyAgents.has(agentId)) {
            listener.secretsHydrationFreshnessByAgent.set(agentId, Date.now());
          }
        })
        .catch((err) => {
          debugWarn(
            "secrets-sync",
            `Failed to refresh secrets for agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          if (listener.secretsHydrationByAgent.get(agentId) === promise) {
            listener.secretsHydrationByAgent.delete(agentId);
          }
        });

      listener.secretsHydrationByAgent.set(agentId, promise);
    }
    if (canRefreshInBackground) return;
    await promise;
    if (
      !listener.secretsDirtyAgents.has(agentId) &&
      !listener.secretsHydrationByAgent.has(agentId)
    )
      return;
  }
}
