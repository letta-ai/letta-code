import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import {
  type AppServerClient,
  createAppServerClient,
} from "@/app-server-client";
import { getApiRequestConfig } from "@/backend/api/request";
import { listenerControlUrl } from "@/headless-listener-launch";
import { extractHttpStatus } from "@/telemetry/error-reporting";

export async function connectRemoteWorker(
  connectionId: string,
  scope: { agentId: string; conversationId: string },
): Promise<AppServerClient> {
  const auth = await getApiRequestConfig();
  const client = createAppServerClient({
    url: listenerControlUrl(auth.baseUrl, connectionId, {
      agent_id: scope.agentId,
      conversation_id: scope.conversationId,
    }),
    authToken: auth.apiKey,
    WebSocket,
    requestTimeoutMs: 30_000,
  });
  try {
    await client.connect();
    client.startStatusHeartbeat();
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function connectRemoteWorkerWithRetry(
  connect: () => Promise<AppServerClient>,
  signal?: AbortSignal,
): Promise<AppServerClient> {
  const backoffs = [1_000, 3_000];
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await connect();
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      const status = extractHttpStatus(message);
      const transient =
        status !== undefined
          ? status >= 500
          : /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket closed|connection reset|timed out|closed before opening/i.test(
              message,
            );
      const backoff = backoffs[attempt];
      if (!transient || backoff === undefined) throw error;
      await delay(backoff, undefined, { signal });
    }
  }
}

export async function recoverRemoteLaunchWithRetry(
  connect: () => Promise<AppServerClient>,
  recover: (client: AppServerClient) => Promise<void>,
  disconnect: () => void,
  signal?: AbortSignal,
  delayMs?: number,
): Promise<void> {
  const backoffs = [1_000, 3_000];
  for (let attempt = 0; ; attempt++) {
    const client = await connectRemoteWorkerWithRetry(connect, signal);
    try {
      await recover(client);
      return;
    } catch (error) {
      disconnect();
      const backoff = backoffs[attempt];
      if (
        backoff === undefined ||
        !(
          error instanceof Error && error.message === "App-server socket closed"
        )
      )
        throw error;
      await delay(delayMs ?? backoff, undefined, { signal });
    }
  }
}
