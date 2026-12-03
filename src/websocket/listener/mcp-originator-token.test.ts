import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type WebSocket from "ws";
import * as authority from "@/agent/mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  deleteMcpOriginatorToken,
  getMcpOriginatorToken,
  mcpOriginatorTokenCount,
  setMcpOriginatorToken,
} from "@/agent/mcp-originator-tokens";
import { createBuffers } from "@/cli/helpers/accumulator";
import * as errorReporting from "@/telemetry/error-reporting";
import { clearExternalTools } from "@/tools/manager";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { ordinaryInputIdentity } from "./input-disposition";
import { completeInputReplay } from "./input-terminal-journal";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { consumeQueuedTurn } from "./queue";
import { setActiveRuntime } from "./runtime";
import { safeSocketSend } from "./socket-send";
import type { ListenerTransport } from "./transport";
import { createTurnCorrelation } from "./turn-correlation";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import { applyTurnOriginSwap, createTurnFinalizer } from "./turn-finalizer";
import type {
  IncomingMessage,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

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

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for listener state");
}

function buildHandler(
  listener: ListenerRuntime,
  socket: MockSocket,
  processed: IncomingMessage[],
) {
  return createListenerMessageHandler({
    runtime: listener,
    socket: socket as unknown as WebSocket,
    opts: makeListenerOptions(),
    processQueuedTurn: async (incoming) => {
      processed.push(incoming);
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
    processIncomingMessage: async (incoming) => {
      processed.push(incoming);
    },
  });
}

function inputFrame(
  fields: Record<string, unknown>,
  requestId = "req-1",
): Buffer {
  const {
    super_run_id,
    mcp_originator_token,
    client_message_id,
    ...payloadFields
  } = fields;
  return Buffer.from(
    JSON.stringify({
      type: "input",
      request_id: requestId,
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      ...(super_run_id !== undefined ? { super_run_id } : {}),
      ...(mcp_originator_token !== undefined ? { mcp_originator_token } : {}),
      payload: {
        kind: "create_message",
        messages: [
          {
            role: "user",
            content: "hello",
            ...(client_message_id !== undefined ? { client_message_id } : {}),
          },
        ],
        ...payloadFields,
      },
    }),
  );
}

afterEach(() => {
  clearMcpOriginatorTokens();
  authority.resetMcpOriginatorAuthority();
  clearExternalTools();
  setActiveRuntime(null);
});

describe("MCP originator token ingestion", () => {
  test("holds a delivered token in memory and carries only the id on the message", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    );

    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
    await waitFor(() => processed.length === 1);
    expect(processed[0]?.mcpOriginatorSuperRunId).toBe("sr-1");
    expect(processed[0]?.mcpOriginatorTokenPresent).toBe(true);
    expect(JSON.stringify(processed[0])).not.toContain("mst_one.secret-a");
    expect("mcpOriginatorToken" in (processed[0] ?? {})).toBe(false);
  });

  test("payload-carried delivery fields are ignored; only the top-level frame counts", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "input",
          request_id: "req-payload-smuggle",
          runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
          payload: {
            kind: "create_message",
            super_run_id: "sr-smuggle",
            mcp_originator_token: "mst_smuggle.secret-x",
            messages: [{ role: "user", content: "hello" }],
          },
        }),
      ),
    );

    await waitFor(() => processed.length === 1);
    expect(processed[0]?.mcpOriginatorSuperRunId).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-smuggle")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("a duplicate re-ack refreshes the live run's re-minted token", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({
        client_message_id: "m-1",
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    );
    await waitFor(() => processed.length === 1);
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");

    await handleMessage(
      inputFrame(
        {
          client_message_id: "m-1",
          super_run_id: "sr-1",
          mcp_originator_token: "mst_one.secret-b",
        },
        "req-2",
      ),
    );
    await waitFor(
      async () => (await getMcpOriginatorToken("sr-1")) === "mst_one.secret-b",
    );
    expect(processed.length).toBe(1);
  });

  test("a duplicate re-ack with a LIVE durable owner may recreate the token (crash recovery)", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({
        client_message_id: "m-1",
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    );
    await waitFor(() => processed.length === 1);
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");

    deleteMcpOriginatorToken("sr-1");
    await handleMessage(
      inputFrame(
        {
          client_message_id: "m-1",
          super_run_id: "sr-1",
          mcp_originator_token: "mst_one.secret-b",
        },
        "req-2",
      ),
    );
    await waitFor(
      async () => (await getMcpOriginatorToken("sr-1")) === "mst_one.secret-b",
    );
    expect(processed.length).toBe(1);
  });

  test("a duplicate re-ack after a TERMINAL disposition cannot resurrect the token", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({
        client_message_id: "m-1",
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    );
    await waitFor(() => processed.length === 1);
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");

    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const identity = ordinaryInputIdentity("m-1");
    completeInputReplay(runtime, identity ? [identity] : []);
    deleteMcpOriginatorToken("sr-1");
    await handleMessage(
      inputFrame(
        {
          client_message_id: "m-1",
          super_run_id: "sr-1",
          mcp_originator_token: "mst_one.secret-b",
        },
        "req-2",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
    expect(processed.length).toBe(1);
  });

  test("stays inert when the delivery carries no token", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(inputFrame({}));

    await waitFor(() => processed.length === 1);
    expect(processed[0]?.mcpOriginatorSuperRunId).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("ignores a token delivered without its super run id", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({ mcp_originator_token: "mst_one.secret-a" }),
    );

    await waitFor(() => processed.length === 1);
    expect(processed[0]?.mcpOriginatorSuperRunId).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("an unattributed super run id rides along without a stored token", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(inputFrame({ super_run_id: "sr-2" }));

    await waitFor(() => processed.length === 1);
    expect(processed[0]?.mcpOriginatorSuperRunId).toBe("sr-2");
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("a tokenless redelivery clears the run's previously held token", async () => {
    const listener = createRuntime();
    const socket = new MockSocket();
    initializeMockConnection(listener, socket);
    setActiveRuntime(listener);
    const processed: IncomingMessage[] = [];
    const handleMessage = buildHandler(listener, socket, processed);

    await handleMessage(
      inputFrame({
        client_message_id: "m-1",
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    );
    await waitFor(() => processed.length === 1);
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");

    await handleMessage(
      inputFrame({ client_message_id: "m-2", super_run_id: "sr-1" }, "req-2"),
    );
    await waitFor(() => processed.length === 2);
    expect(processed[1]?.mcpOriginatorSuperRunId).toBe("sr-1");
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
  });
});

describe("MCP originator batch resolution", () => {
  function enqueueMessage(
    runtime: ReturnType<typeof getOrCreateScopedRuntime>,
    content: string,
    mcpOriginatorSuperRunId?: string,
    mcpOriginatorTokenPresent?: boolean,
    preserveExisting = false,
  ): void {
    enqueueInboundUserMessage(
      runtime,
      {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        actingUserId: "same-actor",
        ...(mcpOriginatorSuperRunId ? { mcpOriginatorSuperRunId } : {}),
        ...(mcpOriginatorSuperRunId
          ? { mcpOriginatorTokenPresent: Boolean(mcpOriginatorTokenPresent) }
          : {}),
        messages: [{ role: "user", content }],
      },
      "same-actor",
      { preserveExisting },
    );
  }

  test("an originator-unanimous batch keeps its super run id", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    enqueueMessage(runtime, "first", "sr-1");
    enqueueMessage(runtime, "second", "sr-1");

    const consumed = consumeQueuedTurn(runtime);
    expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBe("sr-1");
  });

  for (const [firstId, firstPresent, secondId, secondPresent] of [
    ["sr-1", true, "sr-2", true],
    ["sr-1", true, undefined, false],
    [undefined, false, "sr-1", true],
    ["sr-1", false, "sr-1", true],
    ["sr-1", true, "sr-1", false],
  ] as const) {
    test(`merges FIFO ${firstId}/${firstPresent} then ${secondId}/${secondPresent} unattributed`, async () => {
      const runtime = getOrCreateScopedRuntime(
        createRuntime(),
        "agent-1",
        "conv-1",
      );
      setMcpOriginatorToken("sr-1", "mst_one.secret-a");
      setMcpOriginatorToken("sr-2", "mst_two.secret-b");
      enqueueMessage(runtime, "first", firstId, firstPresent);
      enqueueMessage(runtime, "second", secondId, secondPresent);
      const consumed = consumeQueuedTurn(runtime);
      expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBeUndefined();
      expect(consumed?.queuedTurn.messages).toHaveLength(2);
      expect(runtime.queueRuntime.length).toBe(0);
      expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
      expect(await getMcpOriginatorToken("sr-2")).toBe(
        secondId === "sr-2" ? undefined : "mst_two.secret-b",
      );
    });
  }

  for (const kind of [
    "cron_prompt",
    "task_notification",
    "mod_continue",
  ] as const) {
    for (const processFirst of [true, false]) {
      test(`${kind} merges with attributed work unattributed, processFirst=${processFirst}`, async () => {
        const runtime = getOrCreateScopedRuntime(
          createRuntime(),
          "agent-1",
          "conv-1",
        );
        function enqueueProcess() {
          runtime.queueRuntime.enqueue({
            kind,
            source: kind,
            text: "process work",
            content: [{ type: "text", text: "process work" }],
            agentId: "agent-1",
            conversationId: "conv-1",
          } as Parameters<typeof runtime.queueRuntime.enqueue>[0]);
        }
        if (processFirst) enqueueProcess();
        enqueueMessage(runtime, "A", "sr-1", true);
        if (!processFirst) enqueueProcess();
        const consumed = consumeQueuedTurn(runtime);
        expect(consumed?.queuedTurn.messages).toHaveLength(2);
        expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBeUndefined();
        expect(consumed?.queuedTurn.processOwnedTurn).toBeUndefined();
        expect(runtime.queueRuntime.length).toBe(0);
      });
    }
  }

  test("missing stored payload is unattributed, even with the same actor", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    enqueueMessage(runtime, "missing", "sr-1", true);
    const missing = runtime.queueRuntime.peekReady()[0];
    if (!missing) throw new Error("Missing queue item");
    runtime.queuedMessagesByItemId.delete(missing.id);
    enqueueMessage(runtime, "A", "sr-1", true);
    const consumed = consumeQueuedTurn(runtime);
    expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBeUndefined();
    expect(consumed?.queuedTurn.messages).toHaveLength(2);
    expect(runtime.queueRuntime.length).toBe(0);
  });

  test("drains every READY item while preserving a paused item", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    enqueueMessage(runtime, "paused B", "sr-2", true);
    runtime.queueRuntime.pause();
    enqueueMessage(runtime, "A first", "sr-1", true, true);
    enqueueMessage(runtime, "A second", "sr-1", true, true);
    enqueueMessage(runtime, "ready B", "sr-2", true, true);
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toHaveLength(3);
    expect(runtime.queueRuntime.length).toBe(1);
    expect(runtime.queueRuntime.pausedCount).toBe(1);
    expect(runtime.queuedMessagesByItemId.size).toBe(1);
    runtime.queueRuntime.resume();
    expect(consumeQueuedTurn(runtime)?.queuedTurn.messages).toHaveLength(1);
  });

  test("an id-unanimous batch with uniform token presence stays attributed", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    enqueueMessage(runtime, "first", "sr-1", true);
    enqueueMessage(runtime, "second", "sr-1", true);

    const consumed = consumeQueuedTurn(runtime);
    expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBe("sr-1");
    expect(consumed?.queuedTurn.messages).toHaveLength(2);
  });

  test("an originator-unanimous batch keeps its run's held token", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    enqueueMessage(runtime, "first", "sr-1");
    enqueueMessage(runtime, "second", "sr-1");

    const consumed = consumeQueuedTurn(runtime);
    expect(consumed?.queuedTurn.mcpOriginatorSuperRunId).toBe("sr-1");
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
  });
});

describe("MCP originator token lifecycle", () => {
  function buildFinalizer(mcpOriginatorSuperRunId: string) {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const transport: ListenerTransport = {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    };
    const incoming: IncomingMessage = {
      type: "message",
      agentId: "agent-1",
      conversationId: "conv-1",
      mcpOriginatorSuperRunId,
      messages: [{ role: "user", content: "hello" }],
    };
    const finalizer = createTurnFinalizer({
      runtime,
      turnLease: lease,
      socket: transport,
      ownership: createTurnDurabilityOwnership(),
      turnCorrelation: createTurnCorrelation(runtime, incoming, "batch-1"),
      buffers: createBuffers(),
      agentId: "agent-1",
      conversationId: "conv-1",
      mcpOriginatorSuperRunId,
    });
    return { finalizer, incoming, lease, runtime };
  }

  test("steering and terminal completion report rejected originator retirements", async () => {
    const { finalizer, incoming, runtime } = buildFinalizer("sr-1");
    const failure = new Error("Authority unavailable");
    const headerless = spyOn(
      authority,
      "markMcpOriginatorHeaderless",
    ).mockRejectedValue(failure);
    const terminal = spyOn(
      authority,
      "markMcpOriginatorTerminal",
    ).mockRejectedValue(failure);
    const report = spyOn(
      errorReporting,
      "trackBoundaryError",
    ).mockImplementation(() => {});
    try {
      enqueueInboundUserMessage(runtime, {
        ...incoming,
        mcpOriginatorTokenPresent: true,
      });
      enqueueInboundUserMessage(runtime, {
        ...incoming,
        mcpOriginatorSuperRunId: undefined,
      });
      const merged = consumeQueuedTurn(runtime)?.queuedTurn;
      if (!merged) throw new Error("Expected a merged turn");
      expect(merged.messages).toHaveLength(2);
      expect(merged.mcpOriginatorSuperRunId).toBeUndefined();
      applyTurnOriginSwap(incoming, merged, null);
      expect(
        finalizer.finishTurn({
          stopReason: "end_turn",
          conversationId: "conv-1",
        }).finished,
      ).toBe(true);
      await setImmediate();
      expect(
        report.mock.calls
          .filter(([event]) => event.error === failure)
          .map(([event]) => event.context)
          .sort(),
      ).toEqual([
        "listener_retire_mcp_originator_on_mixed_merge",
        "listener_retire_mcp_originator_on_terminal",
        "listener_retire_mcp_originators_on_origin_swap",
      ]);
    } finally {
      headerless.mockRestore();
      terminal.mockRestore();
      report.mockRestore();
    }
  });

  test("a terminal turn drops its run's held token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    const { finalizer } = buildFinalizer("sr-1");

    const transition = finalizer.finishTurn({
      stopReason: "end_turn",
      conversationId: "conv-1",
    });

    expect(transition.finished).toBe(true);
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-2")).toBe("mst_two.secret-b");
  });

  test("a rejected terminal commit keeps the held token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    const { finalizer } = buildFinalizer("sr-1");
    const transition = finalizer.finishTurn({
      stopReason: "end_turn",
      conversationId: "conv-1",
      canCommit: () => false,
    });

    expect(transition.finished).toBe(false);
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
  });
});
