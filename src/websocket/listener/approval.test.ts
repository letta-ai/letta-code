import { describe, expect, mock, test } from "bun:test";
import WebSocket from "ws";
import type { ApprovalResponseBody, ControlRequest } from "@/types/protocol_v2";
import {
  rejectPendingApprovalResolvers,
  requestApprovalOverWS,
  resolvePendingApprovalResolver,
  validateApprovalResultIds,
} from "./approval";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { cleanupListenerConnection } from "./connection-lifecycle";
import { handleApprovalResponseInput } from "./control-inputs";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createIncomingMessage } from "./inbound-dispatch";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime, stopRuntime } from "./lifecycle";
import { buildLoopStatus } from "./protocol-outbound";
import { consumeQueuedTurn } from "./queue";
import { clearConversationRuntimeState } from "./runtime";
import { finishListenerTurn } from "./turn-terminal";
import type { ConversationRuntime } from "./types";

class MockSocket {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readyState: number;
  closeCalls = 0;
  removeAllListenersCalls = 0;
  sentPayloads: string[] = [];

  constructor(readyState: number = WebSocket.OPEN) {
    this.readyState = readyState;
  }

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  isOpen(): boolean {
    return this.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.closeCalls += 1;
  }

  removeAllListeners(): this {
    this.removeAllListenersCalls += 1;
    return this;
  }
}

function createScopedRuntime(
  agentId: string = "agent-1",
  conversationId: string = "default",
): ConversationRuntime {
  return getOrCreateScopedRuntime(createRuntime(), agentId, conversationId);
}

function beginApprovalWait(runtime: ConversationRuntime) {
  return runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
    initialStatus: "WAITING_ON_APPROVAL",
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

function makeSuccessResponse(requestId: string): ApprovalResponseBody {
  return {
    request_id: requestId,
    decision: { behavior: "allow" },
  };
}

test.each([
  ["DEBUG", "0"],
  ["DEBUG", "false"],
  ["DEBUG", "letta:*"],
  ["LETTA_DEBUG", "0"],
  ["LETTA_DEBUG", "false"],
  ["LETTA_DEBUG", "letta:*"],
])("approval mismatch validation stays disabled for %s=%s", (name, value) => {
  const originalDebug = process.env.DEBUG;
  const originalLettaDebug = process.env.LETTA_DEBUG;
  const originalConsoleError = console.error;
  const consoleError = mock(() => {});
  console.error = consoleError;
  delete process.env.DEBUG;
  delete process.env.LETTA_DEBUG;
  process.env[name] = value;
  try {
    expect(() =>
      validateApprovalResultIds(
        [{ approval: { toolCallId: "expected" } }],
        [
          {
            type: "tool",
            tool_call_id: "different",
            status: "success",
            tool_return: "ok",
          },
        ],
      ),
    ).not.toThrow();
    expect(consoleError).not.toHaveBeenCalled();
  } finally {
    console.error = originalConsoleError;
    if (originalDebug === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = originalDebug;
    if (originalLettaDebug === undefined) delete process.env.LETTA_DEBUG;
    else process.env.LETTA_DEBUG = originalLettaDebug;
  }
});

describe("listener approval lifecycle", () => {
  test("routes approvals and terminal outcomes to batched and steered senders in order", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const scope = {
      agent_id: runtime.agentId,
      conversation_id: runtime.conversationId,
    };
    const contexts = ["one", "two", "three"].map((sender) => ({
      client_message_id: sender,
      routing_context: { sender },
    }));
    const enqueue = (index: number) => {
      const entry = contexts[index];
      if (!entry) throw new Error("Missing test input");
      enqueueInboundUserMessage(
        runtime,
        createIncomingMessage(scope, {
          kind: "create_message",
          messages: [
            {
              role: "user",
              content: "message",
              client_message_id: entry.client_message_id,
            },
          ],
          routing_context: entry.routing_context,
        }),
      );
    };
    enqueue(0);
    enqueue(1);
    const batch = consumeQueuedTurn(runtime);
    expect(batch?.queuedTurn.routingContexts).toEqual(contexts.slice(0, 2));
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      routingContexts: batch?.queuedTurn.routingContexts,
    });
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      lease,
      "perm-route",
      makeControlRequest("perm-route"),
    );
    expect(
      socket.sentPayloads.map((frame) => JSON.parse(frame)),
    ).toContainEqual(
      expect.objectContaining({
        type: "control_request",
        routing_contexts: contexts.slice(0, 2),
      }),
    );
    resolvePendingApprovalResolver(
      runtime,
      makeSuccessResponse("perm-route"),
      "legacy",
    );
    await pending;
    enqueue(2);
    consumeQueuedTurn(runtime, { continuation: true });
    finishListenerTurn(runtime, lease, {
      socket,
      turnId: "turn-route",
      stopReason: "error",
      conversationId: runtime.conversationId,
      forgetWork: () => {},
    });
    expect(
      socket.sentPayloads.map((frame) => JSON.parse(frame)),
    ).toContainEqual(
      expect.objectContaining({
        type: "turn_finished",
        routing_contexts: contexts,
      }),
    );
  });

  test("CLI-launched children deny interactive permission requests like one-shot headless", async () => {
    const runtime = createScopedRuntime();
    runtime.executionSettings = {
      allowed_tools: [],
      disallowed_tools: [],
      disable_memory_guard: false,
    };
    const socket = new MockSocket();
    const lease = beginApprovalWait(runtime);
    expect(
      await requestApprovalOverWS(
        runtime,
        socket,
        lease,
        "perm-child",
        makeControlRequest("perm-child"),
      ),
    ).toEqual({
      request_id: "perm-child",
      decision: {
        behavior: "deny",
        message: "Tool requires approval (headless mode)",
      },
    });
    expect(socket.sentPayloads).toEqual([]);
    expect(runtime.pendingApprovalResolvers.size).toBe(0);
  });

  test("isolates identical approval request ids by connection", async () => {
    const listener = createRuntime();
    const runtimeA = getOrCreateScopedRuntime(listener, "agent-1", "conv-a");
    const runtimeB = getOrCreateScopedRuntime(listener, "agent-1", "conv-b");
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    for (const [connectionId, socket] of [
      ["client-a", socketA],
      ["client-b", socketB],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket,
        options: {
          connectionId,
          wsUrl: "local://test",
          deviceId: "test",
          connectionName: connectionId,
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
    }

    const pendingA = requestApprovalOverWS(
      runtimeA,
      socketA,
      beginApprovalWait(runtimeA),
      "same-request-id",
      makeControlRequest("same-request-id"),
    );
    const pendingB = requestApprovalOverWS(
      runtimeB,
      socketB,
      beginApprovalWait(runtimeB),
      "same-request-id",
      makeControlRequest("same-request-id"),
    );

    expect(
      resolvePendingApprovalResolver(
        runtimeB,
        makeSuccessResponse("same-request-id"),
        "client-b",
      ),
    ).toBe(true);
    await expect(pendingB).resolves.toEqual(
      makeSuccessResponse("same-request-id"),
    );
    expect(runtimeA.pendingApprovalResolvers.size).toBe(1);

    expect(
      resolvePendingApprovalResolver(
        runtimeA,
        makeSuccessResponse("same-request-id"),
        "client-a",
      ),
    ).toBe(true);
    await expect(pendingA).resolves.toEqual(
      makeSuccessResponse("same-request-id"),
    );
  });

  test("isolates identical approval ids across two conversations on one connection", async () => {
    const listener = createRuntime();
    const runtimeA = getOrCreateScopedRuntime(listener, "agent-1", "conv-a");
    const runtimeB = getOrCreateScopedRuntime(listener, "agent-1", "conv-b");
    const socket = new MockSocket();
    openListenerConnection({
      runtime: listener,
      connectionId: "shared-client",
      writer: socket,
      options: {
        connectionId: "shared-client",
        wsUrl: "local://test",
        deviceId: "test",
        connectionName: "shared-client",
        onConnected: () => {},
        onDisconnected: () => {},
        onError: () => {},
      },
    });
    markListenerConnectionInitialized(listener, "shared-client");
    subscribeListenerConnection(listener, "shared-client", {
      agent_id: "agent-1",
      conversation_id: "conv-a",
    });
    subscribeListenerConnection(listener, "shared-client", {
      agent_id: "agent-1",
      conversation_id: "conv-b",
    });

    const pendingA = requestApprovalOverWS(
      runtimeA,
      socket,
      beginApprovalWait(runtimeA),
      "same-request-id",
      makeControlRequest("same-request-id"),
    );
    const pendingB = requestApprovalOverWS(
      runtimeB,
      socket,
      beginApprovalWait(runtimeB),
      "same-request-id",
      makeControlRequest("same-request-id"),
    );

    expect(
      await handleApprovalResponseInput(listener, {
        runtime: { agent_id: "agent-1", conversation_id: "conv-b" },
        response: makeSuccessResponse("same-request-id"),
        connectionId: "shared-client",
        socket,
        opts: { connectionId: "shared-client" },
        processQueuedTurn: async () => {},
      }),
    ).toBe(true);
    await expect(pendingB).resolves.toEqual(
      makeSuccessResponse("same-request-id"),
    );
    expect(runtimeA.pendingApprovalResolvers.size).toBe(1);

    expect(
      await handleApprovalResponseInput(listener, {
        runtime: { agent_id: "agent-1", conversation_id: "conv-a" },
        response: makeSuccessResponse("same-request-id"),
        connectionId: "shared-client",
        socket,
        opts: { connectionId: "shared-client" },
        processQueuedTurn: async () => {},
      }),
    ).toBe(true);
    await expect(pendingA).resolves.toEqual(
      makeSuccessResponse("same-request-id"),
    );
  });

  test("fans approval requests to subscribers and survives one disconnect", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    for (const [connectionId, socket] of [
      ["client-a", socketA],
      ["client-b", socketB],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket,
        options: {
          connectionId,
          wsUrl: "local://test",
          deviceId: "test",
          connectionName: connectionId,
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
      subscribeListenerConnection(listener, connectionId, scope);
    }

    runtime.activeConnectionId = "client-a";
    const pending = requestApprovalOverWS(
      runtime,
      socketA,
      beginApprovalWait(runtime),
      "shared-approval",
      makeControlRequest("shared-approval"),
    );

    expect(socketA.sentPayloads).toHaveLength(1);
    expect(socketB.sentPayloads).toHaveLength(1);
    expect(runtime.pendingApprovalResolvers.size).toBe(2);

    cleanupListenerConnection(listener, "client-a");

    expect(runtime.turnLifecycle.currentLease?.signal.aborted).toBe(false);
    expect(runtime.pendingApprovalResolvers.size).toBe(1);
    expect(
      resolvePendingApprovalResolver(
        runtime,
        makeSuccessResponse("shared-approval"),
        "client-b",
      ),
    ).toBe(true);
    await expect(pending).resolves.toEqual(
      makeSuccessResponse("shared-approval"),
    );
  });

  test("resolving an approval does not falsely finalize its enclosing turn", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const turnLease = beginApprovalWait(runtime);
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      turnLease,
      "perm-status",
      makeControlRequest("perm-status"),
    );

    expect(
      resolvePendingApprovalResolver(
        runtime,
        makeSuccessResponse("perm-status"),
      ),
    ).toBe(true);
    await expect(pending).resolves.toEqual(makeSuccessResponse("perm-status"));
    expect(runtime.loopStatus).toBe("WAITING_ON_APPROVAL");
    expect(runtime.isProcessing).toBe(true);
  });

  test("approval routing and state stay isolated by conversation", async () => {
    const listener = createRuntime();
    const runtimeA = getOrCreateScopedRuntime(listener, "agent-1", "conv-a");
    const runtimeB = getOrCreateScopedRuntime(listener, "agent-1", "conv-b");
    const socket = new MockSocket();
    const turnLeaseA = beginApprovalWait(runtimeA);
    const turnLeaseB = beginApprovalWait(runtimeB);

    const pendingA = requestApprovalOverWS(
      runtimeA,
      socket,
      turnLeaseA,
      "perm-a",
      makeControlRequest("perm-a"),
    );
    const pendingB = requestApprovalOverWS(
      runtimeB,
      socket,
      turnLeaseB,
      "perm-b",
      makeControlRequest("perm-b"),
    );

    expect(
      resolvePendingApprovalResolver(runtimeA, makeSuccessResponse("perm-a")),
    ).toBe(true);
    await expect(pendingA).resolves.toEqual(makeSuccessResponse("perm-a"));
    expect(runtimeB.pendingApprovalResolvers.size).toBe(1);
    expect(
      buildLoopStatus(listener, {
        agent_id: "agent-1",
        conversation_id: "conv-b",
      }).status,
    ).toBe("WAITING_ON_APPROVAL");

    resolvePendingApprovalResolver(runtimeB, makeSuccessResponse("perm-b"));
    await expect(pendingB).resolves.toEqual(makeSuccessResponse("perm-b"));
  });

  test("a non-matching response leaves the pending resolver intact", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const turnLease = beginApprovalWait(runtime);
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      turnLease,
      "perm-1",
      makeControlRequest("perm-1"),
    );

    expect(
      resolvePendingApprovalResolver(runtime, makeSuccessResponse("perm-2")),
    ).toBe(false);
    expect(runtime.pendingApprovalResolvers.size).toBe(1);

    rejectPendingApprovalResolvers(runtime, "cleanup");
    await expect(pending).rejects.toThrow("cleanup");
  });

  test("conversation cleanup rejects approvals and resets ownership atomically", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const turnLease = beginApprovalWait(runtime);
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      turnLease,
      "perm-cleanup",
      makeControlRequest("perm-cleanup"),
    );

    rejectPendingApprovalResolvers(runtime, "socket closed");
    clearConversationRuntimeState(runtime);

    await expect(pending).rejects.toThrow("socket closed");
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(runtime.isProcessing).toBe(false);
    expect(runtime.cancelRequested).toBe(false);
    expect(runtime.loopStatus).toBe("WAITING_ON_INPUT");
  });

  test("stopRuntime rejects pending approvals when callbacks are suppressed", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "default");
    const socket = new MockSocket();
    listener.socket = socket as unknown as WebSocket;
    const turnLease = beginApprovalWait(runtime);
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      turnLease,
      "perm-stop",
      makeControlRequest("perm-stop"),
    );

    stopRuntime(listener, true);

    await expect(pending).rejects.toThrow("Listener runtime stopped");
    expect(socket.removeAllListenersCalls).toBe(1);
    expect(socket.closeCalls).toBe(1);
  });

  test("approval registration survives closed transports and rejects cancelling turns", async () => {
    const closedRuntime = createScopedRuntime();
    const closedSocket = new MockSocket(WebSocket.CLOSED);
    const closedTurnLease = beginApprovalWait(closedRuntime);
    const pendingClosed = requestApprovalOverWS(
      closedRuntime,
      closedSocket,
      closedTurnLease,
      "perm-closed",
      makeControlRequest("perm-closed"),
    );

    expect(closedRuntime.pendingApprovalResolvers.size).toBe(1);
    expect(closedSocket.sentPayloads).toEqual([]);
    expect(
      resolvePendingApprovalResolver(
        closedRuntime,
        makeSuccessResponse("perm-closed"),
      ),
    ).toBe(true);
    await expect(pendingClosed).resolves.toEqual(
      makeSuccessResponse("perm-closed"),
    );

    const cancellingRuntime = createScopedRuntime();
    const turnLease = beginApprovalWait(cancellingRuntime);
    cancellingRuntime.turnLifecycle.requestCancellation({
      cause: "explicit_user",
    });
    await expect(
      requestApprovalOverWS(
        cancellingRuntime,
        new MockSocket(),
        turnLease,
        "perm-cancelled",
        makeControlRequest("perm-cancelled"),
      ),
    ).rejects.toThrow("Cancelled by user");
  });

  test("a stale approval request cannot register against a replacement turn", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const staleTurnLease = beginApprovalWait(runtime);
    clearConversationRuntimeState(runtime);
    const replacementTurnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });

    await expect(
      requestApprovalOverWS(
        runtime,
        socket,
        staleTurnLease,
        "perm-stale",
        makeControlRequest("perm-stale"),
      ),
    ).rejects.toThrow("Cancelled by user");

    expect(runtime.turnLifecycle.isCurrent(replacementTurnLease)).toBe(true);
    expect(runtime.loopStatus).toBe("SENDING_API_REQUEST");
    expect(runtime.pendingApprovalResolvers.size).toBe(0);
    expect(socket.sentPayloads).toEqual([]);
  });

  test("an abort after registration removes and rejects the resolver", async () => {
    const runtime = createScopedRuntime();
    const socket = new MockSocket();
    const turnLease = beginApprovalWait(runtime);
    const pending = requestApprovalOverWS(
      runtime,
      socket,
      turnLease,
      "perm-abort",
      makeControlRequest("perm-abort"),
    );

    expect(runtime.pendingApprovalResolvers.size).toBe(1);
    runtime.turnLifecycle.requestCancellation({ cause: "explicit_user" });

    await expect(pending).rejects.toThrow("Cancelled by user");
    expect(runtime.pendingApprovalResolvers.size).toBe(0);
  });
});
