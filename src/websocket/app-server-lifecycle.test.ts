import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { __testSetBackend, type AgentCreateBody } from "@/backend";
import { LocalBackend } from "@/backend/local";
import { getListenerTelemetrySurface, telemetry } from "@/telemetry";
import { type AppServerHandle, startAppServer } from "@/websocket/app-server";
import { createRuntime, stopRuntime } from "@/websocket/listener/lifecycle";
import {
  getActiveRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import { MAX_PENDING_STARTUP_FRAME_BYTES } from "@/websocket/listener/startup-frame-buffer";

const ORIGINAL_DISABLE_MODS = process.env.LETTA_DISABLE_MODS;
const ORIGINAL_DISABLE_CRON = process.env.LETTA_DISABLE_CRON_SCHEDULER;

function waitForOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
}

function waitForClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

function closeClient(socket: WebSocket | null): void {
  if (
    socket?.readyState === WebSocket.OPEN ||
    socket?.readyState === WebSocket.CONNECTING
  ) {
    socket.close();
  }
}

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

beforeEach(() => {
  process.env.LETTA_DISABLE_MODS = "1";
  process.env.LETTA_DISABLE_CRON_SCHEDULER = "1";
});

afterEach(() => {
  __testSetBackend(null);
  const active = getActiveRuntime();
  if (active) {
    stopRuntime(active, true);
    setActiveRuntime(null);
  }
  if (ORIGINAL_DISABLE_MODS === undefined) {
    delete process.env.LETTA_DISABLE_MODS;
  } else {
    process.env.LETTA_DISABLE_MODS = ORIGINAL_DISABLE_MODS;
  }
  if (ORIGINAL_DISABLE_CRON === undefined) {
    delete process.env.LETTA_DISABLE_CRON_SCHEDULER;
  } else {
    process.env.LETTA_DISABLE_CRON_SCHEDULER = ORIGINAL_DISABLE_CRON;
  }
});

describe("app-server startup lifecycle", () => {
  test("a shared App Server preserves and does not own the listener runtime", async () => {
    const runtime = createRuntime();
    runtime.connectionId = "outbound-listener";
    runtime.connectionName = "primary listener";
    const onWsEvent = mock(() => {});
    runtime.onWsEvent = onWsEvent;
    setActiveRuntime(runtime);
    const handle = await startAppServer({
      listen: "ws://127.0.0.1:0",
      runtime,
      connectionName: "channel loopback",
    });
    const client = new WebSocket(handle.controlUrl);
    await waitForOpen(client);
    await waitFor(
      () => runtime.connections.size === 1,
      "shared App Server connection was not attached to listener runtime",
    );

    expect(getActiveRuntime()).toBe(runtime);
    expect([...runtime.connections.keys()][0]).toMatch(/^app-server-/);
    expect(runtime.connectionId).toBe("outbound-listener");
    expect(runtime.connectionName).toBe("primary listener");
    expect(runtime.onWsEvent).toBe(onWsEvent);

    closeClient(client);
    await handle.close();

    expect(getActiveRuntime()).toBe(runtime);
    expect(runtime.intentionallyClosed).toBe(false);
  });

  test("a bind failure preserves the active runtime and a later start succeeds", async () => {
    const previousSurface = telemetry.getSurface();
    const occupied = createServer();
    await new Promise<void>((resolve) =>
      occupied.listen(0, "127.0.0.1", resolve),
    );
    const port = (occupied.address() as AddressInfo).port;
    const existingRuntime = createRuntime();
    setActiveRuntime(existingRuntime);
    let handle: AppServerHandle | null = null;

    try {
      await expect(
        startAppServer({ listen: `ws://127.0.0.1:${port}` }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect(getActiveRuntime()).toBe(existingRuntime);
      expect(existingRuntime.intentionallyClosed).toBe(false);
      expect(telemetry.getSurface()).toBe(previousSurface);

      await new Promise<void>((resolve, reject) =>
        occupied.close((error) => (error ? reject(error) : resolve())),
      );
      handle = await startAppServer({
        listen: `ws://127.0.0.1:${port}`,
      });

      expect(getActiveRuntime()).not.toBe(existingRuntime);
      expect(existingRuntime.intentionallyClosed).toBe(true);
      expect(telemetry.getSurface()).toBe(getListenerTelemetrySurface());
    } finally {
      await handle?.close();
      if (occupied.listening) {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
    }
    expect(telemetry.getSurface()).toBe(previousSurface);
  });

  test("commands received before initialization are dropped after disconnect", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "letta-init-cancel-"));
    const backend = new LocalBackend({
      storageDir,
      executionMode: "deterministic",
      memfsEnabled: false,
    });
    __testSetBackend(backend);
    let resolveInitialization: (() => void) | undefined;
    const initialization = new Promise<void>((resolve) => {
      resolveInitialization = resolve;
    });
    const handle = await startAppServer({
      listen: "ws://127.0.0.1:0",
      initializeRuntime: () => initialization,
    });
    let client: WebSocket | null = null;

    try {
      client = new WebSocket(handle.controlUrl);
      await waitForOpen(client);
      client.send(
        JSON.stringify({
          type: "runtime_start",
          request_id: "disconnected-start",
          create_agent: {
            body: {
              name: "Must Not Be Created",
              model: "anthropic/claude-sonnet-4-6",
            } as AgentCreateBody,
            pin_global: false,
          },
          create_conversation: {
            body: { summary: "Disconnected initialization" },
          },
          recover_approvals: false,
        }),
      );
      const closed = waitForClose(client);
      client.close();
      await closed;
      await waitFor(
        () => getActiveRuntime()?.connections.size === 0,
        "server did not remove disconnected client",
      );
      resolveInitialization?.();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const agents = (await backend.listAgents({
        limit: 10,
      } as never)) as unknown as { items: unknown[] };
      expect(agents.items).toEqual([]);
      expect(getActiveRuntime()?.connections.size).toBe(0);
    } finally {
      resolveInitialization?.();
      closeClient(client);
      await handle.close();
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("terminates and forgets a local startup ingress flood", async () => {
    let releaseInitialization!: () => void;
    const initialization = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    const handle = await startAppServer({
      listen: "ws://127.0.0.1:0",
      initializeRuntime: () => initialization,
    });
    const client = new WebSocket(handle.controlUrl);
    try {
      await waitForOpen(client);
      const closed = waitForClose(client);
      client.send(Buffer.alloc(MAX_PENDING_STARTUP_FRAME_BYTES + 1));
      await closed;
      await waitFor(
        () => getActiveRuntime()?.connections.size === 0,
        "overflowed local client remained attached",
      );
      releaseInitialization();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(getActiveRuntime()?.connections.size).toBe(0);
    } finally {
      releaseInitialization();
      closeClient(client);
      await handle.close();
    }
  });
});
