import { describe, expect, test } from "bun:test";
import WebSocket from "ws";
import {
  backgroundProcesses,
  backgroundTasks,
} from "@/tools/impl/process_manager";
import type { DeviceStatusUpdateMessage } from "@/types/protocol_v2";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  suspendListenerConnection,
  TO_SUBSCRIBERS,
  toListenerConnection,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createRuntime as createListenerRuntime } from "@/websocket/listener/lifecycle";
import {
  enqueueOutboundFrame,
  OUTBOUND_QUEUE_LIMITS,
} from "@/websocket/listener/outbound-wire";
import {
  emitDeviceStatusUpdateIfChanged,
  emitProtocolV2Message,
} from "@/websocket/listener/protocol-outbound";
import type {
  ConversationRuntime,
  ListenerRuntime,
} from "@/websocket/listener/types";
import { cleanupListenerConnection } from "./connection-lifecycle";

class MockSocket {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sentPayloads: string[] = [];
  terminated = false;

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }
}

function createRuntime(): {
  runtime: ConversationRuntime;
  socket: MockSocket;
} {
  const socket = new MockSocket();
  const listener = {
    socket: socket as never,
    transport: socket as never,
    streamTransport: null,
    eventSeqCounter: 0,
    connections: new Map(),
    connectionIdsByRuntimeKey: new Map(),
    conversationRuntimes: new Map(),
  } as unknown as ListenerRuntime;
  const runtime = {
    listener,
    agentId: "agent-1",
    conversationId: "conv-1",
  } as unknown as ConversationRuntime;
  listener.conversationRuntimes.set("test", runtime);
  return { runtime, socket };
}

describe("emitProtocolV2Message backpressure", () => {
  test("replays a known-unsent terminal delta to a same-ID replacement", async () => {
    const listener = createListenerRuntime();
    const original = new MockSocket();
    original.bufferedAmount =
      OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    const options = {
      connectionId: "relay",
      wsUrl: "ws://relay",
      deviceId: "device",
      connectionName: "relay",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    };
    openListenerConnection({
      runtime: listener,
      connectionId: "relay",
      writer: original as never,
      options,
    });
    markListenerConnectionInitialized(listener, "relay");
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    subscribeListenerConnection(listener, "relay", scope);
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agent_id,
      scope.conversation_id,
    );
    const delta = {
      type: "message",
      id: "stable-terminal-id",
      date: new Date(0).toISOString(),
      message_type: "client_tool_end",
      tool_call_id: "tool-1",
      status: "success",
    } as never;
    const delivery = emitProtocolV2Message(
      original as never,
      runtime,
      { type: "stream_delta", delta } as never,
      scope,
      TO_SUBSCRIBERS,
    );
    original.readyState = WebSocket.CLOSED;
    suspendListenerConnection(listener, "relay");
    await expect(delivery.receipts[0]?.settlement).resolves.toBe("dropped");

    const replacement = new MockSocket();
    openListenerConnection({
      runtime: listener,
      connectionId: "relay",
      writer: replacement as never,
      options,
    });
    markListenerConnectionInitialized(listener, "relay");
    const replay = delivery.replayTo("relay");
    await expect(replay.receipts[0]?.settlement).resolves.toBe("sent");
    const message = JSON.parse(replacement.sentPayloads[0] ?? "{}");
    expect(message.delta.id).toBe("stable-terminal-id");
    expect(original.sentPayloads).toEqual([]);
  });

  test("a burst exceeding 4 MiB drains in order without interrupting the turn", async () => {
    const { runtime, socket } = createRuntime();
    socket.bufferedAmount = OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    const receipts = Array.from(
      { length: 6 },
      (_, i) =>
        emitProtocolV2Message(
          socket as never,
          runtime,
          {
            type: "stream_delta",
            delta: {
              message_type: "assistant_message",
              content: "x".repeat(1024 * 1024),
              id: String(i),
            },
          } as never,
          undefined,
          TO_SUBSCRIBERS,
        ).receipts[0]!.settlement,
    );
    socket.bufferedAmount = 0;
    expect(await Promise.all(receipts)).toEqual(receipts.map(() => "sent"));
    expect(socket.sentPayloads.map((x) => JSON.parse(x).delta.id)).toEqual([
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(socket.terminated).toBe(false);
  });

  test("a full socket disconnects without cancelling its turns or dropping another subscriber", async () => {
    const listener = createListenerRuntime();
    const slow = new MockSocket();
    const fast = new MockSocket();
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    for (const [connectionId, socket] of [
      ["slow", slow],
      ["fast", fast],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket as never,
        options: {
          connectionId,
          connectionIdCanResume: false,
          wsUrl: "ws://test",
          deviceId: "device",
          connectionName: connectionId,
          onConnected() {},
          onDisconnected() {},
          onError() {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
      subscribeListenerConnection(listener, connectionId, scope);
    }
    const leases = ["conv-1", "conv-2"].map((conversationId) => {
      const owner = getOrCreateScopedRuntime(
        listener,
        "agent-1",
        conversationId,
      );
      subscribeListenerConnection(listener, "slow", {
        ...scope,
        conversation_id: conversationId,
      });
      owner.activeConnectionId = "slow";
      return owner.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
      });
    });
    slow.bufferedAmount = OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    const held = enqueueOutboundFrame(slow as never, {
      typeLabel: "backlog",
      frameClass: "critical",
      bytes:
        OUTBOUND_QUEUE_LIMITS.TOTAL_BYTES -
        OUTBOUND_QUEUE_LIMITS.CONTROL_RESERVE -
        OUTBOUND_QUEUE_LIMITS.FAILURE_RESERVE,
      build: () => null,
    });
    expect(held.accepted).toBe(true);
    emitProtocolV2Message(
      slow as never,
      listener,
      {
        type: "stream_delta",
        delta: { message_type: "assistant_message", content: "live" },
      } as never,
      scope,
      TO_SUBSCRIBERS,
    );
    expect(slow.terminated).toBe(true);
    cleanupListenerConnection(listener, "slow");
    expect(await held.settlement).toBe("dropped");
    expect(leases.map((lease) => lease.signal.aborted)).toEqual([false, false]);
    expect(fast.sentPayloads.map((x) => JSON.parse(x).delta.content)).toEqual([
      "live",
    ]);
    expect(fast.terminated).toBe(false);
  });
});

describe("emitProtocolV2Message connection routing", () => {
  test("fans notifications out to subscribers and honors an explicit target", () => {
    const listener = createListenerRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    const socketC = new MockSocket();
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };

    for (const [connectionId, socket] of [
      ["client-a", socketA],
      ["client-b", socketB],
      ["client-c", socketC],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket as never,
        options: {
          connectionId,
          wsUrl: "ws://test",
          deviceId: "test",
          connectionName: connectionId,
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
    }
    subscribeListenerConnection(listener, "client-a", scope);
    subscribeListenerConnection(listener, "client-b", scope);

    emitProtocolV2Message(
      socketC as never,
      runtime,
      {
        type: "update_loop_status",
        loop_status: { status: "WAITING_ON_INPUT", active_run_ids: [] },
      } as never,
      scope,
      TO_SUBSCRIBERS,
    );

    expect(socketA.sentPayloads).toHaveLength(1);
    expect(socketB.sentPayloads).toHaveLength(1);
    expect(socketC.sentPayloads).toHaveLength(0);

    emitProtocolV2Message(
      socketA as never,
      runtime,
      {
        type: "control_request",
        request_id: "approval-1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: {},
          tool_call_id: "tool-1",
          permission_suggestions: [],
          blocked_path: null,
        },
      } as never,
      scope,
      toListenerConnection("client-b"),
    );

    expect(socketA.sentPayloads).toHaveLength(1);
    expect(socketB.sentPayloads).toHaveLength(2);
    expect(socketC.sentPayloads).toHaveLength(0);
  });

  test("drops scoped events when the scope has no subscribers", () => {
    const listener = createListenerRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    for (const [connectionId, socket] of [
      ["client-a", socketA],
      ["client-b", socketB],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket as never,
        options: {
          connectionId,
          wsUrl: "ws://test",
          deviceId: "test",
          connectionName: connectionId,
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
    }

    emitProtocolV2Message(
      socketA as never,
      runtime,
      {
        type: "update_queue",
        queue: [],
      } as never,
      { agent_id: "agent-1", conversation_id: "conv-1" },
      TO_SUBSCRIBERS,
    );

    expect(socketA.sentPayloads).toEqual([]);
    expect(socketB.sentPayloads).toEqual([]);
  });

  test("filters populated background jobs across two runtimes", () => {
    const listener = createListenerRuntime();
    const runtimeA = getOrCreateScopedRuntime(listener, "agent-a", "conv-a");
    const runtimeB = getOrCreateScopedRuntime(listener, "agent-b", "conv-b");
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    for (const [connectionId, socket, agentId, conversationId] of [
      ["client-a", socketA, "agent-a", "conv-a"],
      ["client-b", socketB, "agent-b", "conv-b"],
    ] as const) {
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket as never,
        options: {
          connectionId,
          wsUrl: "ws://test",
          deviceId: "test",
          connectionName: connectionId,
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
        },
      });
      markListenerConnectionInitialized(listener, connectionId);
      subscribeListenerConnection(listener, connectionId, {
        agent_id: agentId,
        conversation_id: conversationId,
      });
    }
    backgroundProcesses.clear();
    backgroundTasks.clear();

    try {
      backgroundProcesses.set("bash-agent-a", {
        process: { kill: () => true },
        command: "agent-a-secret-command",
        stdout: [],
        stderr: [],
        status: "running",
        exitCode: null,
        startTime: new Date("2026-07-27T12:00:00.000Z"),
        runtimeScope: { agentId: "agent-a", conversationId: "conv-a" },
      });
      backgroundTasks.set("task-agent-b", {
        description: "Agent B task",
        subagentType: "review",
        subagentId: "subagent-b",
        status: "running",
        startTime: new Date("2026-07-27T12:01:00.000Z"),
        outputFile: "/tmp/task-agent-b.log",
        runtimeScope: { agentId: "agent-b", conversationId: "conv-b" },
      });
      backgroundProcesses.set("unowned-job", {
        process: { kill: () => true },
        command: "legacy-unowned-command",
        stdout: [],
        stderr: [],
        status: "running",
        exitCode: null,
      });

      emitDeviceStatusUpdateIfChanged(
        socketA as never,
        runtimeA,
        {},
        { force: true },
      );
      emitDeviceStatusUpdateIfChanged(
        socketB as never,
        runtimeB,
        {},
        { force: true },
      );

      expect(socketA.sentPayloads).toHaveLength(1);
      expect(socketB.sentPayloads).toHaveLength(1);
      const statusA = (
        JSON.parse(socketA.sentPayloads[0] ?? "{}") as DeviceStatusUpdateMessage
      ).device_status;
      const statusB = (
        JSON.parse(socketB.sentPayloads[0] ?? "{}") as DeviceStatusUpdateMessage
      ).device_status;

      expect(
        statusA.background_processes.map((process) => process.process_id),
      ).toEqual(["bash-agent-a"]);
      expect(
        statusB.background_processes.map((process) => process.process_id),
      ).toEqual(["task-agent-b"]);
      expect(JSON.stringify(statusB.background_processes)).not.toContain(
        "agent-a-secret-command",
      );
    } finally {
      backgroundProcesses.clear();
      backgroundTasks.clear();
    }
  });
});

describe("emitDeviceStatusUpdateIfChanged", () => {
  test("normalizes runtime scopes without cross-scope leakage", () => {
    const listener = createListenerRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "default");
    const otherRuntime = getOrCreateScopedRuntime(
      listener,
      "agent-2",
      "default",
    );
    const socket = new MockSocket();
    const otherSocket = new MockSocket();

    expect(emitDeviceStatusUpdateIfChanged(socket as never, runtime, {})).toBe(
      true,
    );
    expect(
      emitDeviceStatusUpdateIfChanged(socket as never, runtime, {
        agent_id: "agent-1",
        conversation_id: "default",
      }),
    ).toBe(false);
    expect(
      emitDeviceStatusUpdateIfChanged(socket as never, otherRuntime, {}),
    ).toBe(true);
    expect(
      emitDeviceStatusUpdateIfChanged(otherSocket as never, runtime, {}),
    ).toBe(true);

    expect(socket.sentPayloads).toHaveLength(2);
    expect(otherSocket.sentPayloads).toHaveLength(1);
  });
});
