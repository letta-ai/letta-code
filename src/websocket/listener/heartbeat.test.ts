import { describe, expect, test } from "bun:test";
import { __listenClientTestUtils } from "./client";
import { openListenerConnection } from "./connection";
import { recordListenerPong, startListenerPongHeartbeat } from "./heartbeat";
import { clearRuntimeTimers } from "./runtime";
import type { ListenerTransport } from "./transport";
import type { StartListenerOptions } from "./types";

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

class FakeSocket {
  readonly readyState = 1;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];
  terminateCount = 0;

  constructor(private readonly onSend?: (socket: FakeSocket) => void) {}

  send(data: string): void {
    this.sent.push(data);
    this.onSend?.(this);
  }

  terminate(): void {
    this.terminateCount += 1;
  }
}

function asTransport(socket: FakeSocket): ListenerTransport {
  return socket as unknown as ListenerTransport;
}

function createOptions(connectionId: string): StartListenerOptions {
  return {
    connectionId,
    wsUrl: "local://heartbeat-test",
    deviceId: "heartbeat-device",
    connectionName: "heartbeat-listener",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

describe("cloud heartbeat with a second live connection", () => {
  function openCloudAndAppServerConnections(
    runtime: ReturnType<typeof __listenClientTestUtils.createListenerRuntime>,
    cloud: FakeSocket,
    appServer: FakeSocket,
  ): void {
    openListenerConnection({
      runtime,
      connectionId: "cloud",
      writer: asTransport(cloud),
      options: createOptions("cloud"),
    });
    openListenerConnection({
      runtime,
      connectionId: "app-server-1",
      writer: asTransport(appServer),
      options: createOptions("app-server-1"),
    });
    expect(runtime.socket).toBeNull();
  }

  test("keeps a ponging cloud socket alive while channels are attached", async () => {
    const runtime = __listenClientTestUtils.createListenerRuntime();
    const cloud = new FakeSocket((socket) =>
      recordListenerPong(runtime, asTransport(socket)),
    );
    const appServer = new FakeSocket();
    const reported: string[] = [];
    openCloudAndAppServerConnections(runtime, cloud, appServer);

    try {
      startListenerPongHeartbeat(
        runtime,
        asTransport(cloud),
        (errorType) => reported.push(errorType),
        { intervalMs: 5 },
      );

      await waitFor(
        () => cloud.sent.length >= 8,
        "cloud heartbeat did not keep probing",
      );

      expect(cloud.terminateCount).toBe(0);
      expect(reported).not.toContain("listener_pong_timeout");
      expect(runtime.socket).toBeNull();
    } finally {
      clearRuntimeTimers(runtime);
    }
  });

  test("still terminates a cloud socket that stops answering", async () => {
    const runtime = __listenClientTestUtils.createListenerRuntime();
    const cloud = new FakeSocket();
    const appServer = new FakeSocket();
    const reported: string[] = [];
    openCloudAndAppServerConnections(runtime, cloud, appServer);

    try {
      startListenerPongHeartbeat(
        runtime,
        asTransport(cloud),
        (errorType) => reported.push(errorType),
        { intervalMs: 5 },
      );

      await waitFor(
        () => cloud.terminateCount > 0,
        "silent cloud socket was never terminated",
      );

      expect(cloud.sent.length).toBeGreaterThanOrEqual(3);
      expect(reported).toContain("listener_pong_timeout");
      expect(appServer.terminateCount).toBe(0);
    } finally {
      clearRuntimeTimers(runtime);
    }
  });

  test("a pong on one socket does not vouch for another", async () => {
    const runtime = __listenClientTestUtils.createListenerRuntime();
    const cloud = new FakeSocket();
    const appServer = new FakeSocket();
    const reported: string[] = [];
    openCloudAndAppServerConnections(runtime, cloud, appServer);
    recordListenerPong(runtime, asTransport(appServer));

    try {
      startListenerPongHeartbeat(
        runtime,
        asTransport(cloud),
        (errorType) => reported.push(errorType),
        { intervalMs: 5 },
      );

      await waitFor(
        () => cloud.terminateCount > 0,
        "silent cloud socket was never terminated",
      );
      expect(reported).toContain("listener_pong_timeout");
    } finally {
      clearRuntimeTimers(runtime);
    }
  });
});
