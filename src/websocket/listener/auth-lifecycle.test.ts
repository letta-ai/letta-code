import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { TokenResponse } from "@/auth/oauth";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import type { ControlRequest } from "@/types/protocol_v2";
import {
  startListenerClient,
  stopListenerClient,
} from "@/websocket/listen-client";
import { requestApprovalOverWS } from "@/websocket/listener/approval";
import { __listenerAuthTestUtils } from "@/websocket/listener/auth";
import {
  getOrCreateProcessTransport,
  subscribeListenerConnection,
  TO_SUBSCRIBERS,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { emitProtocolV2Message } from "@/websocket/listener/protocol-outbound";
import { getActiveRuntime } from "@/websocket/listener/runtime";

type ListenerSettings = Awaited<
  ReturnType<typeof settingsManager.getSettingsWithSecureTokens>
>;

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

describe("listener auth lifecycle", () => {
  const originalManaged = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  const originalHome = process.env.HOME;
  const originalDisableCron = process.env.LETTA_DISABLE_CRON_SCHEDULER;
  const originalDisableMods = process.env.LETTA_DISABLE_MODS;
  const originalApiKey = process.env.LETTA_API_KEY;
  const originalBaseUrl = process.env.LETTA_BASE_URL;
  const originalGetSettingsWithSecureTokens =
    settingsManager.getSettingsWithSecureTokens;
  const originalUpdateSettings = settingsManager.updateSettings;
  const originalFlush = settingsManager.flush;

  let testHome: string;
  let server: WebSocketServer;
  let wsUrl: string;
  let settings: ListenerSettings;
  let connections: WebSocket[];
  let connectionChannels: Array<string | null>;
  let authorizations: Array<string | undefined>;
  let messagesByConnection: WeakMap<WebSocket, unknown[]>;

  const refreshAccessTokenMock = mock(async (): Promise<TokenResponse> => {
    throw new Error("refreshAccessToken not mocked");
  });

  beforeEach(async () => {
    stopListenerClient();
    await settingsManager.reset();
    testHome = await mkdtemp(join(tmpdir(), "letta-listener-auth-"));
    process.env.HOME = testHome;
    process.env.LETTA_DISABLE_CRON_SCHEDULER = "1";
    process.env.LETTA_DISABLE_MODS = "1";
    delete process.env.LETTA_API_KEY;
    delete process.env.LETTA_BASE_URL;
    await settingsManager.initialize();

    settings = {
      ...settingsManager.getSettings(),
      env: { LETTA_API_KEY: "initial-access-token" },
      refreshToken: "refresh-token",
      tokenExpiresAt: Date.now() + 60 * 60 * 1000,
    };
    refreshAccessTokenMock.mockReset();
    __listenerAuthTestUtils.setOAuthDepsForTests({
      LETTA_CLOUD_API_URL: "https://api.letta.com",
      refreshAccessToken: refreshAccessTokenMock,
    });
    settingsManager.getSettingsWithSecureTokens = mock(
      async () => settings,
    ) as typeof settingsManager.getSettingsWithSecureTokens;
    settingsManager.updateSettings = mock((updates) => {
      settings = {
        ...settings,
        ...updates,
        env: { ...settings.env, ...updates.env },
      };
    }) as typeof settingsManager.updateSettings;
    settingsManager.flush = mock(
      async () => {},
    ) as typeof settingsManager.flush;

    connections = [];
    connectionChannels = [];
    authorizations = [];
    messagesByConnection = new WeakMap();
    delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${address.port}`;
    server.on("connection", (socket, request) => {
      connections.push(socket);
      const requestUrl = new URL(request.url ?? "/", "ws://127.0.0.1");
      connectionChannels.push(requestUrl.searchParams.get("channel"));
      authorizations.push(request.headers.authorization);
      const messages: unknown[] = [];
      messagesByConnection.set(socket, messages);
      socket.on("message", (data) => {
        try {
          messages.push(JSON.parse(data.toString()));
        } catch {
          messages.push(data.toString());
        }
      });
    });
  });

  afterEach(async () => {
    stopListenerClient();
    await Promise.all(
      [...server.clients].map(
        (connection) =>
          new Promise<void>((resolve) => {
            if (connection.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            connection.once("close", () => resolve());
            connection.terminate();
          }),
      ),
    );
    server.close();
    __listenerAuthTestUtils.setOAuthDepsForTests(null);
    settingsManager.getSettingsWithSecureTokens =
      originalGetSettingsWithSecureTokens;
    settingsManager.updateSettings = originalUpdateSettings;
    settingsManager.flush = originalFlush;
    await settingsManager.reset();
    await removeTestDir(testHome);

    if (originalManaged === undefined)
      delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
    else process.env.LETTA_MANAGED_CLOUD_RUNTIME = originalManaged;
    process.env.HOME = originalHome;
    if (originalDisableCron === undefined) {
      delete process.env.LETTA_DISABLE_CRON_SCHEDULER;
    } else {
      process.env.LETTA_DISABLE_CRON_SCHEDULER = originalDisableCron;
    }
    if (originalDisableMods === undefined) {
      delete process.env.LETTA_DISABLE_MODS;
    } else {
      process.env.LETTA_DISABLE_MODS = originalDisableMods;
    }
    if (originalApiKey === undefined) {
      delete process.env.LETTA_API_KEY;
    } else {
      process.env.LETTA_API_KEY = originalApiKey;
    }
    if (originalBaseUrl === undefined) {
      delete process.env.LETTA_BASE_URL;
    } else {
      process.env.LETTA_BASE_URL = originalBaseUrl;
    }
  });

  function startClient(
    overrides: {
      onConnected?: (connectionId?: string) => void;
      onDisconnected?: () => void;
      onNeedsReregister?: () => void;
      onError?: (error: Error) => void;
      onRetrying?: (
        attempt: number,
        maxAttempts: number,
        nextRetryIn: number,
        connectionId?: string,
      ) => void;
      onConnectionReady?: () => Promise<void>;
      supportsSplitStatusChannels?: boolean;
    } = {},
  ) {
    return startListenerClient({
      connectionId: "connection-id",
      wsUrl,
      deviceId: "device-id",
      connectionName: "listener-name",
      supportsSplitStatusChannels: overrides.supportsSplitStatusChannels,
      onConnected: overrides.onConnected ?? mock(() => {}),
      onDisconnected: overrides.onDisconnected ?? mock(() => {}),
      onNeedsReregister: overrides.onNeedsReregister ?? mock(() => {}),
      onError: overrides.onError ?? mock(() => {}),
      onRetrying: overrides.onRetrying,
      onConnectionReady: overrides.onConnectionReady,
    });
  }

  function makeControlRequest(requestId: string): ControlRequest {
    return {
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: {},
        tool_call_id: requestId.replace("perm-", "call-"),
        permission_suggestions: [],
        blocked_path: null,
      },
    };
  }

  function countConnectionsForChannel(channel: string): number {
    return connectionChannels.filter((value) => value === channel).length;
  }

  function isClientInitialized(): boolean {
    const runtime = getActiveRuntime();
    return (
      runtime?.connections.get("connection-id")?.initialized === true &&
      runtime.socket?.readyState === WebSocket.OPEN &&
      (!runtime.streamSocket ||
        runtime.streamSocket.readyState === WebSocket.OPEN)
    );
  }

  function lastConnectionIndexForChannel(channel: string): number {
    for (let index = connectionChannels.length - 1; index >= 0; index -= 1) {
      if (connectionChannels[index] === channel) return index;
    }
    return -1;
  }

  function getConnectionMessages(index: number): unknown[] {
    const socket = connections[index];
    if (!socket) {
      return [];
    }
    return messagesByConnection.get(socket) ?? [];
  }

  for (const channel of ["control", "stream"]) {
    test.each([4001, 401])(
      `managed ${channel} stops on %i without reconnecting`,
      async (code) => {
        process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
        process.env.LETTA_API_KEY = "sandbox-key";
        const outcome = Promise.withResolvers<string>();
        await startClient({
          supportsSplitStatusChannels: true,
          onRetrying: () => outcome.resolve("retry"),
          onNeedsReregister: () => outcome.resolve("register"),
          onDisconnected: () => outcome.resolve("disconnected"),
          onError: outcome.reject,
        });
        if (code === 401) {
          const listener = getActiveRuntime();
          const peer =
            channel === "control" ? listener?.socket : listener?.streamSocket;
          if (!peer) throw new Error("missing handshake socket");
          peer.emit("unexpected-response", null, { statusCode: code });
        } else {
          await waitFor(
            isClientInitialized,
            "split listener did not initialize",
          );
          connections[lastConnectionIndexForChannel(channel)]?.close(
            4001,
            "Authentication expired",
          );
        }
        expect(await outcome.promise).toBe("disconnected");
        expect(getActiveRuntime()).toBeNull();
      },
    );
  }

  test("managed 1006 reconnects and picks up a rotated key after 4001", async () => {
    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    process.env.LETTA_API_KEY = "first-key";
    await startClient();
    await waitFor(isClientInitialized, "listener did not initialize");
    connections[0]?.terminate();
    await waitFor(
      () => connections.length === 2 && isClientInitialized(),
      "1006 did not reconnect",
    );
    process.env.LETTA_API_KEY = "second-key";
    connections[1]?.close(4001, "Authentication expired");
    await waitFor(
      () => connections.length === 3 && isClientInitialized(),
      "rotated credentials did not reconnect",
    );
    expect(authorizations).toEqual([
      "Bearer first-key",
      "Bearer first-key",
      "Bearer second-key",
    ]);
  });

  test("refreshes missing credentials on a real socket reconnect", async () => {
    await startClient();
    await waitFor(
      () => connections.length === 1 && isClientInitialized(),
      "initial socket did not open",
    );
    expect(authorizations[0]).toBe("Bearer initial-access-token");

    settings = {
      ...settings,
      env: {},
      refreshToken: "refresh-token",
      tokenExpiresAt: undefined,
    };
    refreshAccessTokenMock.mockResolvedValue({
      access_token: "refreshed-access-token",
      refresh_token: "rotated-refresh-token",
      token_type: "Bearer",
      expires_in: 3600,
    });

    connections[0]?.close(4001, "Authentication expired");
    await waitFor(
      () => connections.length === 2 && isClientInitialized(),
      "listener did not reconnect with refreshed credentials",
    );

    expect(authorizations[1]).toBe("Bearer refreshed-access-token");
    expect(settings.refreshToken).toBe("rotated-refresh-token");
  });

  test("queued input survives a transient relay close behind an active turn", async () => {
    await startClient();
    await waitFor(
      () => connections.length === 1 && isClientInitialized(),
      "initial socket did not open",
    );

    const listener = getActiveRuntime();
    expect(listener).not.toBeNull();
    if (!listener?.transport) {
      throw new Error("listener transport missing after connect");
    }
    const conversationRuntime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-1",
    );
    const turnLease = conversationRuntime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "SENDING_API_REQUEST",
    });
    conversationRuntime.queueRuntime.enqueue({
      kind: "message",
      source: "user",
      content: "queued follow-up",
      agentId: "agent-1",
      conversationId: "conv-1",
    } as Parameters<typeof conversationRuntime.queueRuntime.enqueue>[0]);

    const queuedItemBeforeClose = conversationRuntime.queueRuntime.peek()[0] as
      | { content?: unknown }
      | undefined;
    expect(queuedItemBeforeClose?.content).toBe("queued follow-up");

    connections[0]?.close(1000, "relay recycle");
    await waitFor(
      () => connections.length === 2 && isClientInitialized(),
      "listener did not reconnect after transient close",
    );

    expect(getActiveRuntime()).toBe(listener);
    expect(conversationRuntime.turnLifecycle.kind).toBe("active");
    expect(conversationRuntime.queueRuntime.length).toBe(1);
    const queuedItemAfterReconnect =
      conversationRuntime.queueRuntime.peek()[0] as
        | { content?: unknown }
        | undefined;
    expect(queuedItemAfterReconnect?.content).toBe("queued follow-up");

    conversationRuntime.turnLifecycle.finish(turnLease, "cancelled");
  });

  test("split stream supersession tears down old runtime without reconnecting", async () => {
    const onDisconnected = mock(() => {});
    const onNeedsReregister = mock(() => {});
    await startClient({
      onDisconnected,
      onNeedsReregister,
      supportsSplitStatusChannels: true,
    });
    await waitFor(
      () =>
        countConnectionsForChannel("control") === 1 &&
        countConnectionsForChannel("stream") === 1 &&
        isClientInitialized(),
      "initial split sockets did not open",
    );

    const listener = getActiveRuntime();
    expect(listener).not.toBeNull();
    if (!listener?.transport) {
      throw new Error("listener transport missing after connect");
    }
    const conversationRuntime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-1",
    );
    const turnLease = conversationRuntime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "WAITING_ON_APPROVAL",
    });
    conversationRuntime.queueRuntime.enqueue({
      kind: "message",
      source: "user",
      content: "queued follow-up",
      agentId: "agent-1",
      conversationId: "conv-1",
    } as Parameters<typeof conversationRuntime.queueRuntime.enqueue>[0]);
    const pendingApproval = requestApprovalOverWS(
      conversationRuntime,
      listener.transport,
      turnLease,
      "perm-stream-superseded",
      makeControlRequest("perm-stream-superseded"),
    );
    const approvalRejection = pendingApproval.catch((error) => error);
    await waitFor(
      () => conversationRuntime.pendingApprovalResolvers.size === 1,
      "approval resolver was not registered",
    );

    const streamIndex = lastConnectionIndexForChannel("stream");
    connections[streamIndex]?.close(1000, "Replaced by new connection");
    await waitFor(
      () => onDisconnected.mock.calls.length === 1,
      "stream supersession close did not disconnect old runtime",
    );

    const rejection = await approvalRejection;
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe("Listener runtime stopped");
    expect(onNeedsReregister).not.toHaveBeenCalled();
    expect(getActiveRuntime()).toBeNull();
    expect(listener.conversationRuntimes.size).toBe(0);
    expect(conversationRuntime.turnLifecycle.kind).toBe("idle");
    expect(conversationRuntime.queueRuntime.length).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(countConnectionsForChannel("control")).toBe(1);
    expect(countConnectionsForChannel("stream")).toBe(1);
  });

  test("1008 re-registration preserves pending approvals and queued work", async () => {
    const onNeedsReregister = mock(() => {});
    await startClient({ onNeedsReregister });
    await waitFor(
      () => connections.length === 1 && isClientInitialized(),
      "initial socket did not open",
    );

    const listener = getActiveRuntime();
    expect(listener).not.toBeNull();
    if (!listener?.transport) {
      throw new Error("listener transport missing after connect");
    }
    const conversationRuntime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-1",
    );
    const turnLease = conversationRuntime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "WAITING_ON_APPROVAL",
    });
    conversationRuntime.queueRuntime.enqueue({
      kind: "message",
      source: "user",
      content: "queued follow-up",
      agentId: "agent-1",
      conversationId: "conv-1",
    } as Parameters<typeof conversationRuntime.queueRuntime.enqueue>[0]);
    const pendingApproval = requestApprovalOverWS(
      conversationRuntime,
      listener.transport,
      turnLease,
      "perm-terminal",
      makeControlRequest("perm-terminal"),
    );
    const approvalRejection = pendingApproval.catch((error) => error);
    await waitFor(
      () => conversationRuntime.pendingApprovalResolvers.size === 1,
      "approval resolver was not registered",
    );

    connections[0]?.close(1008, "Environment not found");
    await waitFor(
      () => onNeedsReregister.mock.calls.length === 1,
      "1008 close did not request re-registration",
    );

    expect(getActiveRuntime()).toBe(listener);
    expect(listener.conversationRuntimes.size).toBe(1);
    expect(conversationRuntime.turnLifecycle.isCurrent(turnLease)).toBe(true);
    expect(conversationRuntime.pendingApprovalResolvers.size).toBe(1);
    expect(conversationRuntime.queueRuntime.length).toBe(1);
    stopListenerClient();
    expect((await approvalRejection).message).toBe("Listener runtime stopped");
  });

  test("preserves outbound subscriptions and event sequence across reconnect", async () => {
    await startClient();
    await waitFor(
      () =>
        getActiveRuntime()?.connections.get("connection-id")?.initialized ===
        true,
      "initial listener connection did not initialize",
    );
    const runtime = getActiveRuntime();
    expect(runtime).not.toBeNull();
    if (!runtime) return;

    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    const conversationRuntime = getOrCreateScopedRuntime(
      runtime,
      scope.agent_id,
      scope.conversation_id,
    );
    subscribeListenerConnection(runtime, "connection-id", scope);
    emitProtocolV2Message(
      getOrCreateProcessTransport(runtime),
      conversationRuntime,
      { type: "crons_updated", timestamp: 1 } as never,
      scope,
      TO_SUBSCRIBERS,
    );
    await waitFor(
      () =>
        getConnectionMessages(0).some(
          (message) =>
            !!message &&
            typeof message === "object" &&
            (message as { type?: string }).type === "crons_updated",
        ),
      "initial scoped event was not delivered",
    );
    const eventSeqBeforeReconnect =
      runtime.connections.get("connection-id")?.eventSeqCounter ?? 0;

    connections[0]?.close(1000, "reconnect");
    await waitFor(
      () =>
        connections.length === 2 &&
        runtime.connections.get("connection-id")?.initialized === true,
      "listener did not reconnect",
    );

    const reconnected = runtime.connections.get("connection-id");
    expect(reconnected?.subscriptions).toEqual(
      new Set(["agent:agent-1::conversation:conv-1"]),
    );
    expect(reconnected?.eventSeqCounter).toBeGreaterThanOrEqual(
      eventSeqBeforeReconnect,
    );

    emitProtocolV2Message(
      getOrCreateProcessTransport(runtime),
      conversationRuntime,
      { type: "crons_updated", timestamp: 2 } as never,
      scope,
      TO_SUBSCRIBERS,
    );
    await waitFor(
      () =>
        getConnectionMessages(1).some(
          (message) =>
            !!message &&
            typeof message === "object" &&
            (message as { type?: string }).type === "crons_updated",
        ),
      "post-reconnect scoped event was not delivered",
    );
    const resumedEvent = getConnectionMessages(1).find(
      (message) =>
        !!message &&
        typeof message === "object" &&
        (message as { type?: string }).type === "crons_updated",
    ) as { event_seq?: number } | undefined;
    expect(resumedEvent?.event_seq).toBeGreaterThan(eventSeqBeforeReconnect);
  });

  test("does not create a socket after stop wins an in-flight refresh", async () => {
    settings = {
      ...settings,
      env: {},
      refreshToken: "refresh-token",
      tokenExpiresAt: undefined,
    };
    let resolveRefresh: ((tokens: TokenResponse) => void) | undefined;
    refreshAccessTokenMock.mockImplementation(
      () =>
        new Promise<TokenResponse>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const starting = startClient();
    await waitFor(
      () => refreshAccessTokenMock.mock.calls.length === 1,
      "listener did not begin refreshing credentials",
    );

    stopListenerClient();
    resolveRefresh?.({
      access_token: "late-access-token",
      refresh_token: "late-refresh-token",
      token_type: "Bearer",
      expires_in: 3600,
    });
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(connections).toHaveLength(0);
  });
});
