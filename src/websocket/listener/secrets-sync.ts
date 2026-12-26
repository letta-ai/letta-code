import { SYSTEM_REMINDER_CLOSE, SYSTEM_REMINDER_OPEN } from "@/constants";
import { debugLog, debugWarn } from "@/utils/debug";
import {
  __testSetSecretsMaxAgeMs,
  clearSecretsCache,
  initSecretsFromServer,
  isSecretsCacheFresh,
} from "@/utils/secrets-store";
import type { IncomingMessage, ListenerRuntime } from "./types";

export function __testSetFreshnessMs(ms: number | null): void {
  __testSetSecretsMaxAgeMs(ms);
}

function hasSecretUpdate(text: string): boolean {
  for (const part of text.split(SYSTEM_REMINDER_OPEN).slice(1)) {
    const end = part.indexOf(SYSTEM_REMINDER_CLOSE);
    if (end < 0) continue;
    const body = part.slice(0, end);
    if (
      /\bsecrets?\b/i.test(body) &&
      /\b(?:saved|provided|updated|added|removed|deleted|rotated|overwritten|changed|(?:has|was|been) set|now available)\b/i.test(
        body,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function invalidateSecretsForInput(
  listener: ListenerRuntime,
  agentId: string,
  messages: IncomingMessage["messages"],
): void {
  const updated = messages.some((message) => {
    if (!("role" in message) || message.role !== "user") return false;
    return typeof message.content === "string"
      ? hasSecretUpdate(message.content)
      : message.content.some(
          (part) => part.type === "text" && hasSecretUpdate(part.text),
        );
  });
  if (updated) invalidateSecretsCacheForAgent(listener, agentId);
}

export function invalidateSecretsCacheForAgent(
  listener: ListenerRuntime,
  agentId: string,
): void {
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
  agentId: string,
  options?: EnsureSecretsHydratedOptions,
): Promise<void> {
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
          listener.secretsHydrationFreshnessByAgent.delete(agentId);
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
