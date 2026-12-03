import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type WebSocket from "ws";
import {
  configureMcpOriginatorAuthorityPersistenceForTests,
  markMcpOriginatorTerminal,
  resetMcpOriginatorAuthority,
} from "@/agent/mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  getMcpOriginatorToken,
} from "@/agent/mcp-originator-tokens";
import { clearExternalTools } from "@/tools/manager";
import { acquireDurableFileLock } from "@/utils/durable-lock-async";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { setActiveRuntime } from "./runtime";
import { safeSocketSend } from "./socket-send";
import type { ListenerRuntime, StartListenerOptions } from "./types";

class MockSocket {
  readyState = 1;
  sentPayloads: string[] = [];

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }
}

function makeListenerOptions(): StartListenerOptions {
  return {
    connectionId: "conn-test",
    wsUrl: "wss://example.test/ws",
    deviceId: "device-test",
    connectionName: "listener-test",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function initializeMockConnection(
  listener: ListenerRuntime,
  socket: MockSocket,
): void {
  const connection = openListenerConnection({
    runtime: listener,
    connectionId: "conn-test",
    writer: socket as unknown as WebSocket,
    options: makeListenerOptions(),
  });
  markListenerConnectionInitialized(listener, "conn-test", connection);
  subscribeListenerConnection(listener, "conn-test", {
    agent_id: "agent-1",
    conversation_id: "conv-1",
  });
}

describe("pre-commit originator admission gate", () => {
  afterEach(() => {
    clearExternalTools();
    setActiveRuntime(null);
    clearMcpOriginatorTokens();
    configureMcpOriginatorAuthorityPersistenceForTests(null);
    resetMcpOriginatorAuthority();
  });

  function makeOriginatorInputFrame(requestId: string, runId: string): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: "input",
        request_id: requestId,
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
        super_run_id: runId,
        mcp_originator_token: `mst_${runId}`,
        mcp_originator_generation: 1,
        payload: {
          kind: "create_message",
          messages: [
            {
              role: "user",
              content: "hello",
              client_message_id: `cm-${requestId}`,
            },
          ],
        },
      }),
    );
  }

  function makeHandlerHarness(
    listener: ListenerRuntime,
    socket: MockSocket,
    onProcess: () => void,
  ) {
    const opts = makeListenerOptions();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    return createListenerMessageHandler({
      runtime: listener,
      socket: socket as unknown as WebSocket,
      opts,
      processQueuedTurn: async () => {
        onProcess();
      },
      fileCommandSession: { handle: () => false },
      getParsedRuntimeScope: () => null,
      replaySyncStateForRuntime: async () => {},
      getOrCreateScopedRuntime,
      handleApprovalResponseInput: async () => false,
      handleChangeDeviceStateInput: async () => false,
      handleAbortMessageInput: async () => false,
      stampInboundUserMessageOtids: (incoming) => incoming,
      safeSocketSend,
      runDetachedListenerTask: (_label, task) => {
        void task();
      },
      trackListenerError: (error) => {
        throw error;
      },
      processIncomingMessage: async () => {
        onProcess();
      },
    });
  }

  test("a delayed stamped message keeps its place ahead of an unstamped message in the same scope", async () => {
    const root = mkdtempSync(join(tmpdir(), "listener-admission-order-"));
    const path = join(root, "authority.json");
    configureMcpOriginatorAuthorityPersistenceForTests(path);
    const release = await acquireDurableFileLock(path);
    const listener = createRuntime();
    const handle = makeHandlerHarness(listener, new MockSocket(), () => {});
    const local = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const neighbor = getOrCreateScopedRuntime(listener, "agent-1", "conv-2");
    subscribeListenerConnection(listener, "conn-test", {
      agent_id: "agent-1",
      conversation_id: "conv-2",
    });
    const pump = Promise.withResolvers<void>();
    local.messageQueue = neighbor.messageQueue = pump.promise;
    const frame = (id: string, conversation: string, stamped = false) =>
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: id,
          runtime: { agent_id: "agent-1", conversation_id: conversation },
          ...(stamped ? { super_run_id: "ordered-run" } : {}),
          payload: {
            kind: "create_message",
            messages: [{ role: "user", content: id, client_message_id: id }],
          },
        }),
      );
    const first = handle(frame("first", "conv-1", true));
    const second = handle(frame("second", "conv-1"));
    try {
      await handle(frame("neighbor", "conv-2"));
      expect(
        neighbor.queueRuntime.peek().map((item) => item.clientMessageId),
      ).toEqual(["neighbor"]);
      expect(local.queueRuntime.length).toBe(0);
    } finally {
      await release();
      await Promise.all([first, second]);
      pump.resolve();
      rmSync(root, { recursive: true, force: true });
    }
    expect(
      local.queueRuntime.peek().map((item) => item.clientMessageId),
    ).toEqual(["first", "second"]);
    await Promise.all([local.messageQueue, neighbor.messageQueue]);
  });

  test("a retryable admission denial commits nothing and sends NO ack (redelivery retries the whole admission)", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-router-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(path, "{ not json !!!");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();

      const listener = createRuntime();
      const socket = new MockSocket();
      let processed = 0;
      const handleMessage = makeHandlerHarness(listener, socket, () => {
        processed += 1;
      });
      await handleMessage(makeOriginatorInputFrame("req-r8-1", "run-r8-1"));

      expect(socket.sentPayloads).toEqual([]);
      expect(processed).toBe(0);
      expect(await getMcpOriginatorToken("run-r8-1")).toBeUndefined();
      writeFileSync(path, JSON.stringify({ version: 1, records: {} }));
      await handleMessage(makeOriginatorInputFrame("req-r8-1", "run-r8-1"));
      const frames = socket.sentPayloads.map(
        (p) =>
          JSON.parse(p) as {
            type?: string;
            accepted?: boolean;
          },
      );
      expect(
        frames.some((f) => f.type === "input_accepted" && f.accepted === true),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a duplicate waits for readable authority and consumes a retired delivery without recreating a token", async () => {
    const root = mkdtempSync(join(tmpdir(), "originator-duplicate-"));
    try {
      const path = join(root, "authority.json");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      const socket = new MockSocket();
      let processed = 0;
      const handle = makeHandlerHarness(createRuntime(), socket, () => {
        processed++;
      });
      const frame = makeOriginatorInputFrame("duplicate", "run");
      const acknowledgements = () =>
        socket.sentPayloads
          .map((raw) => JSON.parse(raw))
          .filter((msg) => msg.type === "input_accepted");
      await handle(frame);
      expect(acknowledgements()).toHaveLength(1);
      expect(processed).toBe(1);
      writeFileSync(path, "{");
      await handle(frame);
      expect(acknowledgements()).toHaveLength(1);
      writeFileSync(path, JSON.stringify({ version: 1, records: {} }));
      await markMcpOriginatorTerminal("run", 1);
      await handle(frame);
      expect(acknowledgements()).toHaveLength(2);
      expect(acknowledgements()[1]).toMatchObject({
        accepted: true,
        disposition: "started",
      });
      expect(await getMcpOriginatorToken("run")).toBeUndefined();
      expect(processed).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a permanently denied delivery is rejected without committing work (no redelivery loop)", async () => {
    await markMcpOriginatorTerminal("run-r8-2");
    const listener = createRuntime();
    const socket = new MockSocket();
    let processed = 0;
    const handleMessage = makeHandlerHarness(listener, socket, () => {
      processed += 1;
    });
    await handleMessage(makeOriginatorInputFrame("req-r8-2", "run-r8-2"));

    const frames = socket.sentPayloads.map(
      (p) =>
        JSON.parse(p) as {
          type?: string;
          accepted?: boolean;
        },
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe("input_accepted");
    expect(frames[0]?.accepted).toBe(false);
    expect(frames[0]).toMatchObject({
      abortReason: "mcp_originator_denied_permanent",
    });
    expect(processed).toBe(0);
    expect(await getMcpOriginatorToken("run-r8-2")).toBeUndefined();
  });

  test("an admitted delivery acks WITHOUT an abortReason", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    let processed = 0;
    const handleMessage = makeHandlerHarness(listener, socket, () => {
      processed += 1;
    });
    await handleMessage(makeOriginatorInputFrame("req-r9-1", "run-r9-1"));

    const frames = socket.sentPayloads
      .map(
        (p) =>
          JSON.parse(p) as {
            type?: string;
            accepted?: boolean;
            abortReason?: string;
          },
      )
      .filter((frame) => frame.type === "input_accepted");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.accepted).toBe(true);
    expect(frames[0]?.abortReason).toBeUndefined();
    expect(processed).toBe(1);
    expect(await getMcpOriginatorToken("run-r9-1")).toBe(`mst_run-r9-1`);
  });
});
