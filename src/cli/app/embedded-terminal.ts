import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";
import { clearOrganizationId } from "@/agent/organization-id";
import { revokeToken } from "@/auth/oauth";
import { buildLogoutSuccessMessage } from "@/cli/helpers/logout-message";
import { type PermissionMode, permissionMode } from "@/permissions/mode";
import { settingsManager } from "@/settings-manager";
import { debugWarn } from "@/utils/debug";
import { startAppServer } from "@/websocket/app-server";
import {
  startListenerClient,
  stopListenerClient,
} from "@/websocket/listen-client";
import {
  deriveListenerInstanceId,
  registerWithCloud,
} from "@/websocket/listen-register";
import { resolveListenerRegistrationOptions } from "@/websocket/listener/auth";
import { getActiveRuntime } from "@/websocket/listener/runtime";
import type { ListenerClientReplacement } from "@/websocket/listener/types";
import { terminalSocket } from "./terminal-runtime-events";
import { TerminalSession } from "./terminal-session";

type PermissionModeTarget = Pick<TerminalSession, "setPermissionMode">;

/**
 * Pushes the CLI's permission mode to a freshly resumed session. A failed
 * push is reported through the store (and the debug log) so the UI never
 * silently shows a mode the runtime is not enforcing.
 */
export function syncPermissionMode(
  session: { ready(): Promise<unknown> },
  getStore: () => PermissionModeTarget | undefined,
  mode: () => PermissionMode = () => permissionMode.getMode(),
): Promise<void> {
  return session.ready().then(
    () => getStore()?.setPermissionMode(mode()),
    (error) => {
      // TerminalSession awaits the same promise and surfaces this failure.
      debugWarn(
        "embedded-terminal",
        "Skipped permission mode sync; session failed to start: %s",
        error instanceof Error ? error.message : String(error),
      );
    },
  );
}

export async function openEmbeddedTerminal(
  agentId: string,
  conversationId: string,
  cloud: boolean,
  signal: AbortSignal,
  reportCloud: (error?: string) => void,
) {
  const connectionName = `${hostname()} (Letta TUI)`;
  let runtime = getActiveRuntime();
  let ownsListener = false;
  const stopListener = () => {
    if (ownsListener && runtime && getActiveRuntime() === runtime)
      stopListenerClient();
  };
  if (cloud && !runtime) {
    try {
      const deviceId = settingsManager.getOrCreateDeviceId();
      const connectCloud = async (
        replacement?: ListenerClientReplacement,
      ): Promise<void> => {
        const options = await resolveListenerRegistrationOptions(
          deviceId,
          connectionName,
          { allowInteractiveOAuth: false, surface: "listen" },
        );
        signal.throwIfAborted();
        const registration = await registerWithCloud({
          ...options,
          registrationSource: "embedded-terminal",
          listenerInstanceId: deriveListenerInstanceId(
            "listen",
            connectionName,
          ),
        });
        signal.throwIfAborted();
        const starting = startListenerClient({
          ...registration,
          replacement,
          keepRuntimeOnDisconnect: true,
          deviceId,
          connectionName,
          onConnected: () => reportCloud(),
          onDisconnected: () => reportCloud("Disconnected"),
          onError: (error) => reportCloud(error.message),
          onNeedsReregister: (next) => {
            if (signal.aborted || !next) return;
            void connectCloud(next).catch((error) => {
              if (!signal.aborted) reportCloud(String(error));
            });
          },
        });
        runtime = getActiveRuntime();
        ownsListener = true;
        await starting;
      };
      signal.addEventListener("abort", stopListener, { once: true });
      try {
        await connectCloud();
      } finally {
        signal.removeEventListener("abort", stopListener);
      }
    } catch (error) {
      stopListener();
      runtime = null;
      ownsListener = false;
      if (!signal.aborted)
        reportCloud(error instanceof Error ? error.message : String(error));
    }
  }
  signal.throwIfAborted();
  const token = randomBytes(32).toString("hex");
  const handle = await startAppServer({
    listen: "ws://127.0.0.1:0",
    runtime: runtime ?? undefined,
    startProcessServices: !runtime,
    websocketAuth: {
      config: {
        mode: "capability-token",
        source: {
          type: "token-sha256",
          tokenSha256: createHash("sha256").update(token).digest(),
        },
      },
    },
  }).catch((error) => {
    stopListener();
    throw error;
  });
  let activeStore: TerminalSession | undefined;
  const client = new LettaAgentClient({
    backend: "remote",
    url: handle.controlUrl,
    authToken: token,
    WebSocket: terminalSocket((event) =>
      activeStore?.receiveRuntimeEvent(event),
    ),
  });
  const store = new TerminalSession(
    (canUseTool, target) => {
      const session = client.resumeSession(
        target ?? (conversationId === "default" ? agentId : conversationId),
        { canUseTool, cwd: process.cwd() },
      );
      syncPermissionMode(session, () => activeStore);
      return session;
    },
    client,
    async () => {
      const settings = await settingsManager.getSettingsWithSecureTokens();
      if (settings.refreshToken) await revokeToken(settings.refreshToken);
      clearOrganizationId();
      await settingsManager.logout();
      stopListener();
      return buildLogoutSuccessMessage(Boolean(process.env.LETTA_API_KEY));
    },
  );
  activeStore = store;
  return {
    store,

    async close() {
      store.close();
      try {
        await client.close();
      } finally {
        try {
          await handle.close({ waitForHttpDrain: false });
        } finally {
          stopListener();
        }
      }
    },
  };
}
