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
import { OUTBOUND_QUEUE_LIMITS } from "@/websocket/listener/outbound-wire";
import {
  emitDeviceStatusUpdateIfChanged,
  emitProtocolV2Message,
} from "@/websocket/listener/protocol-outbound";
import type {
  ConversationRuntime,
  ListenerRuntime,
} from "@/websocket/listener/types";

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

  test.each(["future_protocol_message", "stream_delta", "update_queue"])(
    "preserves admitted %s frames and reports scoped overflow",
    async (type) => {
      const { runtime, socket } = createRuntime();
      socket.bufferedAmount =
        OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
      const receipts = [];
      for (let i = 0; i < OUTBOUND_QUEUE_LIMITS.MAX_QUEUED_FRAMES + 16; i++) {
        const delivery = emitProtocolV2Message(
          socket as never,
          runtime,
          {
            type,
            i,
            ...(type === "stream_delta"
              ? {
                  delta: {
                    message_type: "assistant_message",
                    content: String(i),
                  },
                }
              : {}),
            ...(type === "update_queue"
              ? {
                  queue: [],
                  removed: [
                    { client_message_id: String(i), disposition: "dequeued" },
                  ],
                }
              : {}),
          } as never,
          undefined,
          TO_SUBSCRIBERS,
        );
        receipts.push(delivery.receipts[0]!.settlement);
      }
      socket.bufferedAmount = 0;
      const settled = await Promise.all(receipts);
      expect(settled).toContain("dropped");
      const delivered = socket.sentPayloads
        .map((x) => JSON.parse(x))
        .filter((x) => x.i !== undefined);
      expect(delivered.map((x) => x.i)).toEqual(
        settled.flatMap((x, i) => (x === "sent" ? [i] : [])),
      );
      expect(delivered.length).toBeGreaterThanOrEqual(
        OUTBOUND_QUEUE_LIMITS.MAX_QUEUED_FRAMES,
      );
      expect(socket.terminated).toBe(false);
    },
  );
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
