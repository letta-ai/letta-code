import { setTimeout as delay } from "node:timers/promises";
import { getClient } from "@/backend/api/client";
import {
  type AgentSandboxOptions,
  ComputerResolutionError,
  type EnvironmentConnection,
  getEnvironmentConnection,
  isEnvironmentOnline,
  resolveAgentSandboxConnectionId,
  resolveEnvironmentConnectionId,
  type SandboxWorkerRestore,
} from "@/backend/api/environments";
import { ApiRequestError } from "@/backend/api/request";
import { isCloudEnvironmentSelector } from "@/headless-environment-response";
import { getErrorMessage } from "@/utils/error";

export interface ParentScope {
  agentId: string;
  conversationId: string;
  actingUserId?: string | null;
}

export function toWorkerRuntimeScope(scope: ParentScope) {
  return {
    agent_id: scope.agentId,
    conversation_id: scope.conversationId,
    ...(scope.actingUserId && { acting_user_id: scope.actingUserId }),
  };
}

export async function resolveExternalWorkerComputer(
  computer: string,
  scope: { agentId: string; conversationId: string },
  cloudOptions?: AgentSandboxOptions,
) {
  if (!isCloudEnvironmentSelector(computer))
    return resolveEnvironmentConnectionId(computer);

  const parentConversationId =
    scope.conversationId && scope.conversationId !== "default"
      ? scope.conversationId
      : undefined;
  const createParams = {
    agent_id: scope.agentId,
    hidden: true,
    ...(parentConversationId
      ? { parent_conversation_id: parentConversationId }
      : {}),
  };
  let conversationId: string;
  try {
    const client = await getClient();
    const conversation = await client.conversations
      .create(createParams)
      .catch((error: unknown) => {
        if (
          !parentConversationId ||
          !error ||
          typeof error !== "object" ||
          !("status" in error) ||
          error.status !== 403
        ) {
          throw error;
        }
        const fallbackParams = { agent_id: scope.agentId, hidden: true };
        return client.conversations.create(fallbackParams);
      });
    conversationId = conversation.id;
  } catch (error) {
    throw new ComputerResolutionError(
      "cloud_conversation_create_failed",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  return resolveAgentSandboxConnectionId(scope.agentId, {
    ...cloudOptions,
    conversationId,
  });
}

function checkPaused(
  environment: EnvironmentConnection | undefined,
  deviceId: string,
) {
  if (environment?.status === "paused") {
    throw new ComputerResolutionError(
      "computer_paused",
      `Computer "${deviceId}" is paused. Choose Connect from its menu bar menu to reconnect.`,
    );
  }
}

export async function resolveCloudWorkerConnection(deviceId: string) {
  const environment = await getEnvironmentConnection(deviceId);
  checkPaused(environment, deviceId);
  if (!isEnvironmentOnline(environment) || !environment.connectionId)
    throw new ComputerResolutionError(
      "computer_offline",
      `Computer "${deviceId}" is offline`,
    );
  return { connectionId: environment.connectionId, environment };
}

export const REMOTE_LAUNCH_OFFLINE_BACKOFFS_MS = [250, 1_000, 3_000] as const;

export async function resolveRemoteLaunchWithRetry({
  computer,
  deviceId,
  resolveNamed,
  launchError,
  signal,
  delayMs,
}: {
  computer: string;
  deviceId: string;
  resolveNamed: () => ReturnType<typeof resolveExternalWorkerComputer>;
  launchError: unknown;
  signal?: AbortSignal;
  delayMs?: number;
}) {
  const backoffs =
    getErrorMessage(launchError) === "App-server socket closed"
      ? REMOTE_LAUNCH_OFFLINE_BACKOFFS_MS
      : [];
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      if (!isCloudEnvironmentSelector(computer)) return await resolveNamed();
      return await resolveCloudWorkerConnection(deviceId);
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !(
          error instanceof ComputerResolutionError &&
          error.code === "computer_offline"
        )
      )
        throw launchError;
      const backoff = backoffs[attempt];
      if (backoff === undefined)
        throw new ComputerResolutionError(
          "computer_offline",
          `${computer} disconnected during the launch: ${error.message}`,
          error,
        );
      await delay(delayMs ?? backoff, undefined, { signal });
    }
  }
}

export function cloudWorkerConversationId(deviceId: string, agentId: string) {
  const prefix = `sandbox-${agentId}-`;
  const suffix = deviceId.startsWith(prefix)
    ? deviceId
        .slice(prefix.length)
        .match(
          /^(conv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-linux-vm$/i,
        )
    : null;
  return suffix?.[1];
}

export async function resolveQualifiedComputer(
  deviceId: string,
  scope: { agentId: string },
  resumeOnly = false,
  restoreWorker?: SandboxWorkerRestore,
) {
  const conversationId = cloudWorkerConversationId(deviceId, scope.agentId);
  let environment: EnvironmentConnection | undefined;
  try {
    environment = await getEnvironmentConnection(deviceId);
  } catch (error) {
    if (
      !(
        resumeOnly &&
        conversationId &&
        error instanceof ApiRequestError &&
        error.status === 404
      )
    )
      return resolveEnvironmentConnectionId(deviceId);
  }

  checkPaused(environment, deviceId);

  if (
    environment &&
    isEnvironmentOnline(environment) &&
    environment.connectionId
  )
    return { connectionId: environment.connectionId, environment };

  if (conversationId && (!environment || environment.deviceId === deviceId)) {
    const resolved = await resolveAgentSandboxConnectionId(scope.agentId, {
      conversationId,
      resumeOnly,
      restoreWorker,
    });
    if (resolved.environment.deviceId !== deviceId)
      throw new Error("Cloud sandbox device changed while waking worker");
    return resolved;
  }
  throw new Error(`Computer "${deviceId}" is offline`);
}
