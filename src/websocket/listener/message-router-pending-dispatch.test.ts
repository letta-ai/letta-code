import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { getBlockedCommands } from "@/permissions/org-command-policy";
import { getBlockedPaths } from "@/permissions/org-file-policy";
import { registerWithCloud } from "@/websocket/listen-register";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { createListenerMessageHandler } from "./message-router";
import { setActiveRuntime } from "./runtime";
import type {
  ConversationRuntime,
  IncomingMessage,
  ListenerRuntime,
  StartListenerOptions,
} from "./types";

class MockSocket {
  readyState = WebSocket.OPEN;

  send(_payload: string): void {}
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

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for listener state");
}

function inputFrame(requestId: string, content: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      type: "input",
      request_id: requestId,
      runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
      payload: {
        kind: "create_message",
        messages: [
          { role: "user", content, client_message_id: `cm-${requestId}` },
        ],
      },
    }),
  );
}

type Ack = { request_id: string; accepted: boolean; disposition?: string };

function setUpRouter(params: {
  processIncomingMessage: (
    incoming: IncomingMessage,
    transport: unknown,
    runtime: ConversationRuntime,
  ) => Promise<void>;
  processQueuedTurn: (incoming: IncomingMessage) => Promise<void>;
}): {
  runtime: ConversationRuntime;
  acks: Ack[];
  handleMessage: (data: Buffer) => Promise<void>;
} {
  const listener: ListenerRuntime = createRuntime();
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const socket = new MockSocket();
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
  setActiveRuntime(listener);
  const acks: Ack[] = [];
  const handleMessage = createListenerMessageHandler({
    runtime: listener,
    socket: socket as unknown as WebSocket,
    opts: makeListenerOptions(),
    processQueuedTurn: (queuedTurn) => params.processQueuedTurn(queuedTurn),
    fileCommandSession: { handle: () => false },
    getParsedRuntimeScope: () => null,
    replaySyncStateForRuntime: async () => {},
    getOrCreateScopedRuntime: () => runtime,
    handleApprovalResponseInput: async () => false,
    handleChangeDeviceStateInput: async () => false,
    handleAbortMessageInput: async () => false,
    stampInboundUserMessageOtids: (incoming) => incoming,
    safeSocketSend: (_target, payload) => {
      const message = payload as Ack & { type?: string };
      if (message.type === "input_accepted") {
        acks.push(message);
      }
      return true;
    },
    runDetachedListenerTask: () => {},
    trackListenerError: () => {},
    processIncomingMessage: (incoming, transport, conversation) =>
      params.processIncomingMessage(incoming, transport, conversation),
  });
  return { runtime, acks, handleMessage };
}

function contentOf(incoming: IncomingMessage): string[] {
  return incoming.messages.flatMap((message) =>
    "content" in message && typeof message.content === "string"
      ? [message.content]
      : [],
  );
}

afterEach(() => {
  setActiveRuntime(null);
});

test("registration and live updates replace the policy only on a valid list", async () => {
  const previous = process.env.LETTA_CONFIG_DIR;
  const dir = await mkdtemp(join(tmpdir(), "listener-policy-"));
  process.env.LETTA_CONFIG_DIR = dir;
  try {
    const { handleMessage } = setUpRouter({
      processIncomingMessage: async () => {},
      processQueuedTurn: async () => {},
    });
    const register = (commandPolicy?: unknown, filePolicy?: unknown) =>
      registerWithCloud(
        {
          serverUrl: "https://example.test",
          apiKey: "test",
          deviceId: "device-test",
          connectionName: "listener-test",
        },
        (async () =>
          Response.json({
            connectionId: "conn-test",
            wsUrl: "wss://example.test/ws",
            commandPolicy,
            filePolicy,
          })) as unknown as typeof fetch,
      );
    const blockedPaths = [{ path: "~/.ssh", description: null }];
    await register(
      {
        blockedCommands: [{ command: " Git   PUSH ", description: null }],
      },
      { blockedPaths },
    );
    await register();
    expect(getBlockedPaths()).toEqual(blockedPaths);
    await expect(register(undefined, { blockedPaths: [{}] })).rejects.toThrow();
    const files = (blocked_paths: unknown) =>
      handleMessage(
        Buffer.from(
          JSON.stringify({ type: "file_policy_update", blocked_paths }),
        ),
      );
    const next = [{ path: "*.pem", description: "Private keys" }];
    await files(next);
    await files([...next, { path: "", description: null }]);
    expect(getBlockedPaths()).toEqual(next);
    await files([]);
    expect(getBlockedPaths()).toEqual([]);
    expect(getBlockedCommands()).toEqual([
      { command: "git push", description: null },
    ]);
    const update = (blocked_commands: unknown) =>
      handleMessage(
        Buffer.from(
          JSON.stringify({ type: "command_policy_update", blocked_commands }),
        ),
      );
    const replacement = [{ command: "gcloud", description: null }];
    await update(replacement);
    await update([{ command: "../unsafe", description: null }]);
    expect(getBlockedCommands()).toEqual(replacement);
    await update([]);
    expect(getBlockedCommands()).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("inputs that arrive while a queued turn is pending", () => {
  test("a second input is acknowledged while the first turn is pending", async () => {
    let releaseTurnA!: () => void;
    const turnAGate = new Promise<void>((resolve) => {
      releaseTurnA = resolve;
    });
    let turnAEntered = false;
    const holdTurnA = async () => {
      turnAEntered = true;
      await turnAGate;
    };
    const { runtime, acks, handleMessage } = setUpRouter({
      processIncomingMessage: holdTurnA,
      processQueuedTurn: holdTurnA,
    });

    await handleMessage(inputFrame("input-a", "turn A"));
    await waitFor(() => turnAEntered);
    expect(runtime.turnLifecycle.kind).toBe("idle");

    await handleMessage(inputFrame("input-b", "turn B"));
    expect(turnAEntered).toBe(true);

    try {
      expect(acks).toContainEqual(
        expect.objectContaining({
          request_id: "input-b",
          accepted: true,
          disposition: "queued",
        }),
      );
    } finally {
      releaseTurnA();
      await runtime.messageQueue;
    }
  });

  test("the pump runs idle input promptly and then runs its queued follow-up", async () => {
    const order: string[] = [];
    let releaseTurnA!: () => void;
    const turnAGate = new Promise<void>((resolve) => {
      releaseTurnA = resolve;
    });
    let turnAEntered = false;
    const { runtime, acks, handleMessage } = setUpRouter({
      processIncomingMessage: async () => {
        throw new Error("content must go through the queue");
      },
      processQueuedTurn: async (incoming) => {
        if (turnAEntered) {
          order.push(`queued:${contentOf(incoming).join(",")}`);
          return;
        }
        turnAEntered = true;
        order.push(`queued:start:${contentOf(incoming).join(",")}`);
        await turnAGate;
        const lease = runtime.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
        await Bun.sleep(5);
        runtime.turnLifecycle.finish(lease, "end_turn");
        order.push(`queued:end:${contentOf(incoming).join(",")}`);
      },
    });

    await handleMessage(inputFrame("input-a", "turn A"));
    await waitFor(() => turnAEntered);
    await handleMessage(inputFrame("input-b", "turn B"));
    await waitFor(() => acks.some((ack) => ack.request_id === "input-b"));
    expect(order).toEqual(["queued:start:turn A"]);

    releaseTurnA();
    await waitFor(() => order.length === 3 && !runtime.queuePumpActive);

    expect(order).toEqual([
      "queued:start:turn A",
      "queued:end:turn A",
      "queued:turn B",
    ]);
    expect(acks).toEqual([
      expect.objectContaining({
        request_id: "input-a",
        accepted: true,
        disposition: "queued",
      }),
      expect.objectContaining({
        request_id: "input-b",
        accepted: true,
        disposition: "queued",
      }),
    ]);
  });
});
