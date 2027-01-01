import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import type { ControlRequest } from "@/types/protocol_v2";
import {
  startListenerClient,
  stopListenerClient,
} from "@/websocket/listen-client";
import {
  requestApprovalOverWS,
  resolvePendingApprovalResolver,
} from "@/websocket/listener/approval";
import {
  closeListenerConnection,
  openListenerConnection,
  subscribeListenerConnection,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createRuntime } from "@/websocket/listener/lifecycle";
import {
  getActiveRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import {
  handleListenerSocketOpenFailure,
  isCurrentSocketPair,
  shouldRecoverOrphanedControlClose,
  terminateControlAfterStreamClose,
  trackReconnectInFlight,
} from "@/websocket/listener/split-stream-lifecycle";
import { LocalListenerTransport } from "@/websocket/listener/transport";
import { enqueueOutboundFrame, OUTBOUND_QUEUE_LIMITS } from "./outbound-wire";
import { emitCanonicalMessageDelta } from "./protocol-outbound";

type ListenerSettings = Awaited<
  ReturnType<typeof settingsManager.getSettingsWithSecureTokens>
>;

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

test("normal stream close retains pair identity until control revokes its generation", () => {
  const runtime = createRuntime();
  const terminate = mock(() => {});
  const control = {
    readyState: WebSocket.OPEN,
    terminate,
  } as unknown as WebSocket;
  const stream = {
    readyState: WebSocket.CLOSED,
  } as unknown as WebSocket;
  runtime.socket = control;
  runtime.streamSocket = stream;
  runtime.streamTransport = stream;
  setActiveRuntime(runtime);

  terminateControlAfterStreamClose(runtime, stream, 1006, Buffer.alloc(0));

  expect(runtime.streamSocket).toBe(stream);
  expect(runtime.streamTransport).toBeNull();
  expect(isCurrentSocketPair(runtime, control, stream)).toBe(true);
  expect(terminate).toHaveBeenCalledTimes(1);
  setActiveRuntime(null);
});

describe("split stream listener lifecycle", () => {
  const originalHome = process.env.HOME;
  const originalDisableCron = process.env.LETTA_DISABLE_CRON_SCHEDULER;
  const originalDisableMods = process.env.LETTA_DISABLE_MODS;
  const originalApiKey = process.env.LETTA_API_KEY;
  const originalBaseUrl = process.env.LETTA_BASE_URL;
  const originalStreamOpenTimeout =
    process.env.LETTA_LISTENER_STREAM_OPEN_TIMEOUT_MS;
  const originalGetSettingsWithSecureTokens =
    settingsManager.getSettingsWithSecureTokens;
  const originalUpdateSettings = settingsManager.updateSettings;
  const originalFlush = settingsManager.flush;

  let testHome: string;
  let settings: ListenerSettings;
  let httpServer: HttpServer;
  let server: WebSocketServer;
  let wsUrl: string;
  let connections: WebSocket[];
  let connectionChannels: Array<string | null>;
  let connectionUrls: URL[];
  let receivedFrames: unknown[][];
  let hangNextStreamUpgrade: boolean;
  let rejectNextStreamUpgrade: boolean;
  let streamUpgradeAttempts: number;
  let stalledUpgradeSockets: Set<Duplex>;
  let controlFrameOnConnect: unknown | null;

  beforeEach(async () => {
    stopListenerClient();
    await settingsManager.reset();
    testHome = await mkdtemp(join(tmpdir(), "letta-split-stream-"));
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
    connectionUrls = [];
    receivedFrames = [];
    hangNextStreamUpgrade = false;
    rejectNextStreamUpgrade = false;
    streamUpgradeAttempts = 0;
    stalledUpgradeSockets = new Set();
    controlFrameOnConnect = null;
    server = new WebSocketServer({ noServer: true });
    httpServer = createServer();
    httpServer.on("upgrade", (request, socket, head) => {
      const requestUrl = new URL(request.url ?? "/", "ws://127.0.0.1");
      const channel = requestUrl.searchParams.get("channel");
      if (channel === "stream") {
        streamUpgradeAttempts += 1;
        if (hangNextStreamUpgrade) {
          hangNextStreamUpgrade = false;
          stalledUpgradeSockets.add(socket);
          socket.once("close", () => stalledUpgradeSockets.delete(socket));
          socket.on("error", () => {});
          return;
        }
        if (rejectNextStreamUpgrade) {
          rejectNextStreamUpgrade = false;
          socket.end(
            "HTTP/1.1 503 Service Unavailable\r\n" +
              "Connection: close\r\n" +
              "Content-Length: 0\r\n\r\n",
          );
          return;
        }
      }
      server.handleUpgrade(request, socket, head, (upgradedSocket) => {
        server.emit("connection", upgradedSocket, request);
      });
    });
    await new Promise<void>((resolve) =>
      httpServer.listen(0, "127.0.0.1", resolve),
    );
    const address = httpServer.address() as AddressInfo;
    wsUrl = `ws://127.0.0.1:${address.port}`;
    server.on("connection", (socket, request) => {
      const index = connections.length;
      connections.push(socket);
      const requestUrl = new URL(request.url ?? "/", "ws://127.0.0.1");
      connectionUrls.push(requestUrl);
      connectionChannels.push(requestUrl.searchParams.get("channel"));
      receivedFrames[index] = [];
      if (requestUrl.searchParams.get("channel") === "control") {
        const frame = controlFrameOnConnect;
        if (frame) socket.send(JSON.stringify(frame));
      }
      socket.on("message", (data) => {
        receivedFrames[index]?.push(JSON.parse(data.toString()) as unknown);
      });
    });
  });

  afterEach(async () => {
    stopListenerClient();
    for (const socket of stalledUpgradeSockets) socket.destroy();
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
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 100);
      server.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 100);
      httpServer.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });

    settingsManager.getSettingsWithSecureTokens =
      originalGetSettingsWithSecureTokens;
    settingsManager.updateSettings = originalUpdateSettings;
    settingsManager.flush = originalFlush;
    await settingsManager.reset();
    await removeTestDir(testHome);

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
    if (originalStreamOpenTimeout === undefined) {
      delete process.env.LETTA_LISTENER_STREAM_OPEN_TIMEOUT_MS;
    } else {
      process.env.LETTA_LISTENER_STREAM_OPEN_TIMEOUT_MS =
        originalStreamOpenTimeout;
    }
  });

  function startClient(overrides: {
    onConnected?: (connectionId?: string) => void;
    onDisconnected?: () => void;
    onNeedsReregister?: () => void;
    onError?: (error: Error) => void;
    onLog?: (message: string) => void;
    supportsPairedListenerGenerations?: boolean;
  }) {
    return startListenerClient({
      connectionId: "connection-id",
      wsUrl,
      deviceId: "device-id",
      connectionName: "listener-name",
      supportsSplitStatusChannels: true,
      supportsPairedListenerGenerations:
        overrides.supportsPairedListenerGenerations,
      onConnected: overrides.onConnected ?? mock(() => {}),
      onDisconnected: overrides.onDisconnected ?? mock(() => {}),
      onNeedsReregister: overrides.onNeedsReregister ?? mock(() => {}),
      onError: overrides.onError ?? mock(() => {}),
      onLog: overrides.onLog,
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

  function lastConnectionIndexForChannel(channel: string): number {
    for (let index = connectionChannels.length - 1; index >= 0; index -= 1) {
      if (connectionChannels[index] === channel) return index;
    }
    return -1;
  }

  function acceptConnection(
    index: number,
    overrides?: { generation?: string },
  ): void {
    const url = connectionUrls[index];
    const socket = connections[index];
    if (!url || !socket) throw new Error("listener connection is missing");
    socket.send(
      JSON.stringify({
        type: "listener_ready",
        connection_generation:
          overrides?.generation ?? url.searchParams.get("connectionGeneration"),
        connection_attempt: Number(url.searchParams.get("connectionAttempt")),
      }),
    );
  }

  test("legacy split startup buffers control frames received before registration", async () => {
    controlFrameOnConnect = {
      type: "app_server_info",
      request_id: "pre-registration",
    };
    const onConnected = mock(() => {});

    await startClient({ onConnected });
    await waitFor(
      () => onConnected.mock.calls.length === 1,
      "legacy split listener did not finish startup",
    );
    const controlIndex = lastConnectionIndexForChannel("control");
    await waitFor(
      () =>
        receivedFrames[controlIndex]?.some(
          (frame) =>
            (frame as { request_id?: string }).request_id ===
            "pre-registration",
        ) ?? false,
      "pre-registration control frame was not replayed after startup",
    );
  });

  test("paired startup waits for exact control and stream acceptance", async () => {
    const onConnected = mock(() => {});
    await startClient({
      onConnected,
      supportsPairedListenerGenerations: true,
    });
    await waitFor(
      () => countConnectionsForChannel("control") === 1,
      "paired control socket did not open",
    );
    expect(countConnectionsForChannel("stream")).toBe(0);
    expect(onConnected).not.toHaveBeenCalled();
    expect(receivedFrames[0]).toEqual([]);

    const controlIndex = lastConnectionIndexForChannel("control");
    const controlUrl = connectionUrls[controlIndex];
    expect(controlUrl?.searchParams.get("connectionGeneration")).toBeTruthy();
    expect(controlUrl?.searchParams.get("connectionAttempt")).toBe("1");
    acceptConnection(controlIndex);

    await waitFor(
      () => countConnectionsForChannel("stream") === 1,
      "paired stream socket did not open after control acceptance",
    );
    const streamIndex = lastConnectionIndexForChannel("stream");
    expect(
      connectionUrls[streamIndex]?.searchParams.get("connectionGeneration"),
    ).toBe(controlUrl?.searchParams.get("connectionGeneration"));
    expect(
      connectionUrls[streamIndex]?.searchParams.get("connectionAttempt"),
    ).toBe("1");
    expect(onConnected).not.toHaveBeenCalled();
    expect(receivedFrames[controlIndex]).toEqual([]);
    expect(receivedFrames[streamIndex]).toEqual([]);
    connections[controlIndex]?.send(
      JSON.stringify({ type: "app_server_info", request_id: "during-startup" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(receivedFrames[controlIndex]).toEqual([]);

    acceptConnection(streamIndex);
    await waitFor(
      () => onConnected.mock.calls.length === 1,
      "listener runtime did not open after both sockets were accepted",
    );
    await waitFor(
      () =>
        receivedFrames[controlIndex]?.some(
          (frame) =>
            (frame as { request_id?: string }).request_id === "during-startup",
        ) ?? false,
      "control frame buffered during startup was not handled",
    );
    const info = receivedFrames[controlIndex]?.find(
      (frame) =>
        (frame as { request_id?: string }).request_id === "during-startup",
    );
    expect(info).toMatchObject({
      capabilities: { input_batch: true },
      process_boot_id: controlUrl?.searchParams.get("process_boot_id"),
    });
  });

  test("orphaned Cloud close can recover while a local connection is open", async () => {
    const runtime = createRuntime();
    setActiveRuntime(runtime);
    const options = {
      connectionId: "local",
      wsUrl,
      deviceId: "device-id",
      connectionName: "local",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    };
    const localSocket = { readyState: WebSocket.OPEN } as WebSocket;
    openListenerConnection({
      runtime,
      connectionId: options.connectionId,
      writer: localSocket,
      options,
    });
    try {
      expect(runtime.socket).toBe(localSocket);
      expect(shouldRecoverOrphanedControlClose(runtime, "cloud")).toBe(true);
      runtime.socket = null;
      expect(shouldRecoverOrphanedControlClose(runtime, "local")).toBe(false);

      runtime.socket = { readyState: WebSocket.CONNECTING } as WebSocket;
      expect(shouldRecoverOrphanedControlClose(runtime, "cloud")).toBe(false);
      runtime.socket = localSocket;
      runtime.reconnectTimeout = setTimeout(() => {}, 60_000);
      try {
        expect(shouldRecoverOrphanedControlClose(runtime, "cloud")).toBe(false);
      } finally {
        clearTimeout(runtime.reconnectTimeout);
        runtime.reconnectTimeout = null;
      }

      const reconnect = Promise.withResolvers<void>();
      const tracked = trackReconnectInFlight(runtime, reconnect.promise);
      try {
        expect(shouldRecoverOrphanedControlClose(runtime, "cloud")).toBe(false);
      } finally {
        reconnect.resolve();
        await tracked;
      }
      expect(shouldRecoverOrphanedControlClose(runtime, "cloud")).toBe(true);
    } finally {
      runtime.socket = null;
      closeListenerConnection(runtime, options.connectionId);
    }
  });

  test("mismatched acceptance reconnects with a new generation and attempt", async () => {
    const onConnected = mock(() => {});
    const onError = mock(() => {});
    await startClient({
      onConnected,
      onError,
      supportsPairedListenerGenerations: true,
    });
    await waitFor(
      () => countConnectionsForChannel("control") === 1,
      "first paired control socket did not open",
    );
    const firstControlIndex = lastConnectionIndexForChannel("control");
    const firstUrl = connectionUrls[firstControlIndex];
    acceptConnection(firstControlIndex, { generation: "wrong-generation" });

    await waitFor(
      () => countConnectionsForChannel("control") === 2,
      "listener did not reconnect after mismatched acceptance",
    );
    expect(countConnectionsForChannel("stream")).toBe(0);
    const secondControlIndex = lastConnectionIndexForChannel("control");
    const secondUrl = connectionUrls[secondControlIndex];
    const bootId = firstUrl?.searchParams.get("process_boot_id");
    expect(bootId).toBeTruthy();
    expect(secondUrl?.searchParams.get("process_boot_id")).toBe(bootId);
    expect(secondUrl?.searchParams.get("connectionAttempt")).toBe("2");
    expect(secondUrl?.searchParams.get("connectionGeneration")).not.toBe(
      firstUrl?.searchParams.get("connectionGeneration"),
    );

    acceptConnection(secondControlIndex);
    await waitFor(
      () => countConnectionsForChannel("stream") === 1,
      "replacement paired stream did not open",
    );
    const runtime = getActiveRuntime();
    const control = runtime?.socket;
    const stream = runtime?.streamSocket;
    if (!runtime || !control || !stream) {
      throw new Error("replacement socket pair missing");
    }
    const connectionId = "local";
    openListenerConnection({
      runtime,
      connectionId,
      writer: new LocalListenerTransport(),
      options: {
        connectionId,
        wsUrl,
        deviceId: "device-id",
        connectionName: "local",
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      },
    });
    const pairSurvivedOpen = isCurrentSocketPair(runtime, control, stream);
    closeListenerConnection(runtime, connectionId);
    const pairSurvivedClose = isCurrentSocketPair(runtime, control, stream);
    if (!pairSurvivedClose) {
      control.terminate();
      stream.terminate();
    }
    expect(pairSurvivedOpen).toBe(true);
    expect(pairSurvivedClose).toBe(true);

    acceptConnection(lastConnectionIndexForChannel("stream"));
    await waitFor(
      () => onConnected.mock.calls.length === 1,
      "replacement pair did not become active",
    );
    expect(onError).not.toHaveBeenCalled();
  });

  test("a delayed old stream cannot become active after reconnect starts", async () => {
    const onConnected = mock(() => {});
    await startClient({
      onConnected,
      supportsPairedListenerGenerations: true,
    });
    await waitFor(
      () => countConnectionsForChannel("control") === 1,
      "first paired control socket did not open",
    );
    const firstControlIndex = lastConnectionIndexForChannel("control");
    acceptConnection(firstControlIndex);
    await waitFor(
      () => countConnectionsForChannel("stream") === 1,
      "first paired stream socket did not open",
    );
    const firstStreamIndex = lastConnectionIndexForChannel("stream");
    const staleClientStream = getActiveRuntime()?.streamSocket;
    expect(staleClientStream).not.toBeNull();
    expect(onConnected).not.toHaveBeenCalled();

    connections[firstControlIndex]?.terminate();
    await waitFor(
      () => countConnectionsForChannel("control") === 2,
      "replacement control socket did not open",
    );
    if (connections[firstStreamIndex]?.readyState === WebSocket.OPEN) {
      acceptConnection(firstStreamIndex);
    }
    expect(onConnected).not.toHaveBeenCalled();

    const secondControlIndex = lastConnectionIndexForChannel("control");
    expect(
      connectionUrls[secondControlIndex]?.searchParams.get("connectionAttempt"),
    ).toBe("2");
    acceptConnection(secondControlIndex);
    await waitFor(
      () => countConnectionsForChannel("stream") === 2,
      "replacement stream socket did not open",
    );
    const secondStreamIndex = lastConnectionIndexForChannel("stream");
    acceptConnection(secondStreamIndex);
    await waitFor(
      () => onConnected.mock.calls.length === 1,
      "replacement pair did not become active",
    );
    expect(getActiveRuntime()?.streamSocket).not.toBe(staleClientStream);
  });

  test("stream overflow reconnects both sockets and resumes the active conversation", async () => {
    const onConnected = mock(() => {});
    await startClient({ onConnected });
    await waitFor(
      () => onConnected.mock.calls.length === 1,
      "listener did not connect",
    );
    const listener = getActiveRuntime();
    if (!listener?.streamSocket || !listener.transport)
      throw new Error("missing stream");
    const transport = listener.transport;
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    subscribeListenerConnection(listener, "connection-id", scope);
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.activeConnectionId = "connection-id";
    const { TOTAL_BYTES, CONTROL_RESERVE, FAILURE_RESERVE } =
      OUTBOUND_QUEUE_LIMITS;
    const backlog = enqueueOutboundFrame(listener.streamSocket, {
      typeLabel: "backlog",
      frameClass: "critical",
      bytes: TOTAL_BYTES - CONTROL_RESERVE - FAILURE_RESERVE,
      ready: new Promise<void>(() => {}),
      build: () => null,
    });
    expect(backlog.accepted).toBe(true);
    const send = (id: string) =>
      emitCanonicalMessageDelta(
        transport,
        runtime,
        {
          type: "message",
          id,
          date: new Date().toISOString(),
          message_type: "assistant_message",
          content: id,
        },
        scope,
      );
    send("before");
    await waitFor(
      () => onConnected.mock.calls.length === 2,
      "stream overflow did not reconnect",
    );
    expect(await backlog.settlement).toBe("dropped");
    expect(lease.signal.aborted).toBe(false);
    expect(runtime.turnLifecycle.isCurrent(lease)).toBe(true);
    send("after");
    const index = lastConnectionIndexForChannel("stream");
    await waitFor(
      () =>
        receivedFrames[index]?.some(
          (frame) =>
            (frame as { delta?: { id: string } }).delta?.id === "after",
        ) ?? false,
      "replacement stream missed live output",
    );
    runtime.turnLifecycle.finish(lease, "end_turn");
  });

  test("split stream handshake stall retries without clearing runtime turn state", async () => {
    process.env.LETTA_LISTENER_STREAM_OPEN_TIMEOUT_MS = "500";
    const onConnected = mock(() => {});
    const onDisconnected = mock(() => {});
    const onNeedsReregister = mock(() => {});
    const onError = mock(() => {});
    await startClient({
      onConnected,
      onDisconnected,
      onNeedsReregister,
      onError,
    });
    await waitFor(
      () =>
        countConnectionsForChannel("control") === 1 &&
        countConnectionsForChannel("stream") === 1 &&
        onConnected.mock.calls.length === 1,
      "initial split sockets did not open",
    );
    expect(onConnected).toHaveBeenCalledTimes(1);

    const listener = getActiveRuntime();
    expect(listener).not.toBeNull();
    if (!listener?.transport) {
      throw new Error("listener transport missing after connect");
    }
    const capturedTransport = listener.transport;
    const conversationRuntime = getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-1",
    );
    const turnLease = conversationRuntime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "EXECUTING_CLIENT_SIDE_TOOL",
      executingToolCallIds: ["call-1"],
    });
    conversationRuntime.turnLifecycle.setRunId(turnLease, "run-1");
    conversationRuntime.queueRuntime.enqueue({
      kind: "message",
      source: "user",
      content: "queued during stalled stream reconnect",
      agentId: "agent-1",
      conversationId: "conv-1",
    } as Parameters<typeof conversationRuntime.queueRuntime.enqueue>[0]);
    const pendingApproval = requestApprovalOverWS(
      conversationRuntime,
      capturedTransport,
      turnLease,
      "perm-stream-stall",
      makeControlRequest("perm-stream-stall"),
    );
    const approvalResult = pendingApproval.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    await waitFor(
      () => conversationRuntime.pendingApprovalResolvers.size === 1,
      "approval resolver was not registered",
    );

    hangNextStreamUpgrade = true;
    const staleControlSocket = listener.socket;
    const staleStreamSocket = listener.streamSocket ?? null;
    if (!staleControlSocket || !staleStreamSocket) {
      throw new Error("initial split socket pair missing");
    }
    const initialControlIndex = lastConnectionIndexForChannel("control");
    connections[initialControlIndex]?.terminate();
    await waitFor(
      () =>
        countConnectionsForChannel("control") === 2 &&
        streamUpgradeAttempts === 2,
      "replacement control did not open with stalled stream handshake",
    );
    expect(onConnected).toHaveBeenCalledTimes(1);

    await waitFor(
      () =>
        countConnectionsForChannel("control") === 3 &&
        countConnectionsForChannel("stream") === 2 &&
        streamUpgradeAttempts === 3 &&
        stalledUpgradeSockets.size === 0 &&
        onConnected.mock.calls.length === 2,
      "listener did not retry after stalled split stream handshake",
    );

    expect(getActiveRuntime()).toBe(listener);
    expect(conversationRuntime.turnLifecycle.kind).toBe("active");
    expect(conversationRuntime.loopStatus).toBe("WAITING_ON_APPROVAL");
    expect(conversationRuntime.queueRuntime.length).toBe(1);
    expect(conversationRuntime.pendingApprovalResolvers.size).toBe(1);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onNeedsReregister).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    const recoveredControlSocket = listener.socket;
    const recoveredStreamSocket = listener.streamSocket;
    const trackStaleFailure = mock(() => {});
    handleListenerSocketOpenFailure({
      runtime: listener,
      controlSocket: staleControlSocket,
      streamSocket: staleStreamSocket,
      error: new Error("late failure from stale open handler"),
      trackListenerError: trackStaleFailure,
    });
    expect(trackStaleFailure).not.toHaveBeenCalled();
    expect(listener.socket).toBe(recoveredControlSocket);
    expect(listener.streamSocket).toBe(recoveredStreamSocket);
    expect(onError).not.toHaveBeenCalled();

    const controlCountAfterRecovery = countConnectionsForChannel("control");
    const streamCountAfterRecovery = countConnectionsForChannel("stream");
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(countConnectionsForChannel("control")).toBe(
      controlCountAfterRecovery,
    );
    expect(countConnectionsForChannel("stream")).toBe(streamCountAfterRecovery);

    expect(
      resolvePendingApprovalResolver(conversationRuntime, {
        request_id: "perm-stream-stall",
        decision: { behavior: "allow" },
      }),
    ).toBe(true);
    expect(await approvalResult).toMatchObject({
      ok: true,
      value: {
        request_id: "perm-stream-stall",
        decision: { behavior: "allow" },
      },
    });
    expect(conversationRuntime.pendingApprovalResolvers.size).toBe(0);

    conversationRuntime.turnLifecycle.finish(turnLease, "end_turn");
  });
});
