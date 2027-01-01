import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { settingsManager } from "@/settings-manager";
import { removeTestDir } from "@/test-utils/test-fs";
import {
  startListenerClient,
  stopListenerClient,
} from "@/websocket/listen-client";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { getActiveRuntime } from "@/websocket/listener/runtime";

type ListenerSettings = Awaited<
  ReturnType<typeof settingsManager.getSettingsWithSecureTokens>
>;

const ENV_KEYS = [
  "NODE_ENV",
  "HOME",
  "LETTA_DISABLE_CRON_SCHEDULER",
  "LETTA_DISABLE_MODS",
  "LETTA_API_KEY",
  "LETTA_BASE_URL",
  "LETTA_LISTENER_STARTUP_DEADLINE_MS",
  "LETTA_CONFIG_DIR",
  "LETTA_LISTENER_STATE_JOURNAL",
] as const;
const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);
const originalGetSettingsWithSecureTokens =
  settingsManager.getSettingsWithSecureTokens;
const originalUpdateSettings = settingsManager.updateSettings;
const originalFlush = settingsManager.flush;

let testHome: string;
let server: WebSocketServer;
let wsUrl: string;
let serverSockets: WebSocket[];

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

beforeEach(async () => {
  stopListenerClient();
  await settingsManager.reset();
  testHome = await mkdtemp(join(tmpdir(), "letta-startup-deadline-"));
  process.env.HOME = testHome;
  process.env.LETTA_DISABLE_CRON_SCHEDULER = "1";
  process.env.LETTA_DISABLE_MODS = "1";
  process.env.LETTA_LISTENER_STARTUP_DEADLINE_MS = "100";
  delete process.env.LETTA_API_KEY;
  delete process.env.LETTA_BASE_URL;
  await settingsManager.initialize();

  const settings: ListenerSettings = {
    ...settingsManager.getSettings(),
    env: { LETTA_API_KEY: "access-token" },
    refreshToken: "refresh-token",
    tokenExpiresAt: Date.now() + 60 * 60 * 1000,
  };
  settingsManager.getSettingsWithSecureTokens = mock(
    async () => settings,
  ) as typeof settingsManager.getSettingsWithSecureTokens;
  settingsManager.updateSettings = mock(
    () => {},
  ) as typeof settingsManager.updateSettings;
  settingsManager.flush = mock(async () => {}) as typeof settingsManager.flush;

  serverSockets = [];
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (socket) => {
    serverSockets.push(socket);
    const pongs = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"pong"}');
    }, 10);
    socket.once("close", () => clearInterval(pongs));
  });
});

afterEach(async () => {
  stopListenerClient();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 100);
    server.close(() => {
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
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test(
  "legacy journal state does not block startup or cause autonomous replay",
  async () => {
    const logs: string[] = [];
    const requests: string[] = [];
    let readyCount = 0;
    const backend = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      const url = request.url ?? "";
      if (url.startsWith("/v1/agents/agent-1/runtime-status")) {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            statuses: [{ conversation_id: "conv-1", state: "IDLE" }],
          }),
        );
        return;
      }
      if (url.startsWith("/v1/agents/agent-1") && !url.includes("/messages")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ id: "agent-1", name: "agent" }));
        return;
      }
    });
    await new Promise<void>((resolve) =>
      backend.listen(0, "127.0.0.1", resolve),
    );
    process.env.LETTA_BASE_URL = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const onError = mock((_error: Error) => {});
    process.env.LETTA_CONFIG_DIR = testHome;
    process.env.LETTA_LISTENER_STATE_JOURNAL = "1";
    const namespace = join(
      testHome,
      "state",
      createHash("sha256")
        .update(process.env.LETTA_BASE_URL)
        .digest("hex")
        .slice(0, 24),
    );
    await mkdir(join(namespace, "listener-journal"), { recursive: true });
    const selector = join(namespace, "listener-format");
    await writeFile(
      selector,
      JSON.stringify({ format: "journal", generation: "old" }),
    );
    try {
      await startListenerClient({
        connectionId: "conn-recovery",
        wsUrl,
        deviceId: "device-id",
        connectionName: "listener-name",
        onConnected: () => {},
        onConnectionReady: async () => {
          readyCount += 1;
        },
        onDisconnected: mock(() => {}),
        onNeedsReregister: mock(() => {}),
        onError,
        onLog: (message) => logs.push(message),
      });
      await waitFor(
        () => readyCount === 1,
        "initial connection never became ready",
      );
      serverSockets[0]?.terminate();
      await waitFor(
        () => readyCount === 2,
        "listener never became ready after a stalled reconnect",
      );
      expect(JSON.parse(await readFile(selector, "utf8"))).toEqual({
        format: "journal",
        generation: "old",
      });
      expect(requests.some((url) => url.includes("/conv-1"))).toBe(false);
      await Bun.sleep(150);
      expect(logs).not.toContain(
        "Listener startup did not finish within 100ms; reconnecting",
      );
      expect(serverSockets).toHaveLength(2);
      expect(serverSockets[1]?.readyState).toBe(WebSocket.OPEN);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      stopListenerClient();
      backend.closeAllConnections();
      backend.close();
    }
  },
  { timeout: 20_000 },
);

test("a terminal 1008 reconnects with the journal disabled while the old turn is draining", async () => {
  process.env.NODE_ENV = "production";
  process.env.LETTA_CONFIG_DIR = testHome;
  process.env.LETTA_LISTENER_STATE_JOURNAL = "0";
  const reregister = Promise.withResolvers<void>();
  const options = {
    connectionId: "original",
    wsUrl,
    deviceId: "device-id",
    connectionName: "listener-name",
    onConnected() {},
    onDisconnected() {},
    onError(error: Error) {
      throw error;
    },
    onNeedsReregister: () => reregister.resolve(),
  };
  await startListenerClient(options);
  await waitFor(
    () => getActiveRuntime()?.connections.get("original")?.initialized === true,
    "initial connection did not open",
  );
  const listener = getActiveRuntime();
  if (!listener) throw new Error("Missing listener");
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: testHome,
    initialStatus: "PROCESSING_API_RESPONSE",
  });
  const turn = Promise.withResolvers<void>();
  runtime.messageQueue = turn.promise;
  try {
    serverSockets[0]?.close(1008, "Listener pair is not current");
    await reregister.promise;
    expect(listener.intentionallyClosed).toBe(true);
    await Promise.all([
      startListenerClient({ ...options, connectionId: "replacement" }),
      waitFor(
        () =>
          getActiveRuntime()?.connections.get("replacement")?.initialized ===
          true,
        "fresh connection waited for the old turn",
        3000,
      ),
    ]);
    expect(getActiveRuntime()).not.toBe(listener);
  } finally {
    turn.resolve();
  }
});

test("a 25.3 MB input receives a correlated rejection and the next input succeeds on the same socket", async () => {
  const ready = Promise.withResolvers<void>();
  await startListenerClient({
    connectionId: "large-input",
    wsUrl,
    deviceId: "device",
    connectionName: "listener",
    onConnected: () => {},
    onConnectionReady: async () => ready.resolve(),
    onDisconnected: () => {},
    onError: (error) => ready.reject(error),
  });
  await ready.promise;
  const peer = serverSockets[0];
  const listener = getActiveRuntime();
  if (!peer || !listener) throw new Error("Listener is unavailable");
  const scope = { agent_id: "agent-large", conversation_id: "conv-large" };
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agent_id,
    scope.conversation_id,
  );
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const replies: Record<string, unknown>[] = [];
  peer.on("message", (raw) => {
    const reply = JSON.parse(raw.toString());
    if (reply.type === "input_accepted") replies.push(reply);
  });
  const send = (request_id: string, content: string) =>
    peer.send(
      JSON.stringify({
        payload: {
          kind: "create_message",
          messages: [{ role: "user", content, client_message_id: request_id }],
        },
        type: "input",
        request_id,
        runtime: scope,
      }),
    );
  try {
    send("large", "x".repeat(25_300_000));
    await waitFor(
      () => replies.length > 0,
      "No acknowledgement for oversized input",
      2_000,
    );
    expect(replies[0]).toMatchObject({
      request_id: "large",
      runtime: scope,
      accepted: false,
      error: expect.any(String),
    });
    send("healthy", "hello");
    await waitFor(
      () => replies.length > 1,
      "No acknowledgement for healthy input",
      2_000,
    );
    expect(replies[1]).toMatchObject({
      request_id: "healthy",
      runtime: scope,
      accepted: true,
    });
    expect(peer.readyState).toBe(WebSocket.OPEN);
  } finally {
    runtime.turnLifecycle.finish(lease, "end_turn");
  }
});
