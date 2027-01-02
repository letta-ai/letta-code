import { setTimeout as delay } from "node:timers/promises";
import type { AppServerClient } from "@/app-server-client";
import { ComputerResolutionError } from "@/backend/api/environments";
import { getErrorMessage } from "@/utils/error";
import { REMOTE_SUBAGENT_MESSAGE_TIMEOUT_MS } from "./claude-steer-timeouts";
import { CLOUD_REPOSITORY_CLONE_TIMEOUT_MS } from "./cloud-repository-wait";
import { cloudWorkerConversationId } from "./remote-external-worker-computer";

export const REMOTE_FOLLOW_UP_OFFLINE_BACKOFFS_MS = [
  1_000, 2_000, 4_000, 8_000,
] as const;

export class RemoteFollowUpUnconfirmedError extends Error {}
export class RemoteFollowUpTimeoutError extends RemoteFollowUpUnconfirmedError {}
export class RemoteFollowUpSocketClosedError extends RemoteFollowUpUnconfirmedError {}

async function reconnect(
  connect: () => Promise<AppServerClient>,
  signal?: AbortSignal,
  delayMs?: number,
) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await connect();
    } catch (error) {
      const offline =
        error instanceof ComputerResolutionError
          ? error.code === "computer_offline"
          : /^Computer ".*" is offline(?:\.|$)/.test(getErrorMessage(error));
      const backoff = REMOTE_FOLLOW_UP_OFFLINE_BACKOFFS_MS[attempt];
      if (!offline || backoff === undefined) throw error;
      await delay(delayMs ?? backoff, undefined, { signal });
    }
  }
}

export async function sendRemoteFollowUpWithReconnect(
  client: AppServerClient,
  command: Parameters<AppServerClient["sendSubagentMessage"]>[0],
  connect: () => Promise<AppServerClient>,
  attach: (client: AppServerClient) => void,
  computer: string,
  signal?: AbortSignal,
  delayMs?: number,
) {
  const timeoutMs = cloudWorkerConversationId(
    computer,
    command.runtime.agent_id,
  )
    ? REMOTE_SUBAGENT_MESSAGE_TIMEOUT_MS + CLOUD_REPOSITORY_CLONE_TIMEOUT_MS
    : REMOTE_SUBAGENT_MESSAGE_TIMEOUT_MS;
  let retrying = false;
  signal?.throwIfAborted();
  try {
    try {
      return await client.sendSubagentMessage(command, { timeoutMs });
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "App-server socket closed"
      )
        throw error;
      retrying = true;
      client.close();
      const reconnected = await reconnect(connect, signal, delayMs);
      attach(reconnected);
      signal?.throwIfAborted();
      return await reconnected.sendSubagentMessage(command, { timeoutMs });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.message === "App-server socket closed")
      throw new RemoteFollowUpSocketClosedError(
        `The connection to ${computer} dropped before it confirmed the follow-up, even after one retry. The message may not have been delivered; check the worker's output, or send it again.`,
      );
    if (
      error instanceof Error &&
      error.message === `Timed out waiting for ${command.request_id}`
    )
      throw new RemoteFollowUpTimeoutError(
        `${computer} didn't confirm the follow-up within ${Math.round(timeoutMs / 1000)}s. The message may not have been delivered; check the worker's output, or send it again.`,
      );
    if (retrying)
      throw new RemoteFollowUpUnconfirmedError(getErrorMessage(error), {
        cause: error,
      });
    throw error;
  }
}
