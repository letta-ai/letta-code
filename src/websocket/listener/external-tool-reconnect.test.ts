import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearExternalTools,
  executeTool,
  prepareToolExecutionContextForModel,
} from "@/tools/manager";
import type { ExternalToolCallRequestMessage } from "@/types/protocol_v2";
import {
  openListenerConnection,
  suspendListenerConnection,
} from "@/websocket/listener/connection";
import {
  handleExternalToolCallResponseCommand,
  registerRuntimeExternalTools,
} from "@/websocket/listener/external-tools";
import {
  createRuntime,
  startConnectedListenerRuntime,
  stopRuntime,
} from "@/websocket/listener/lifecycle";
import {
  clearConversationRuntimeState,
  getOrCreateConversationRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import type { LocalTransport } from "@/websocket/listener/transport";
import type {
  ListenerRuntime,
  StartListenerOptions,
} from "@/websocket/listener/types";

const CONNECTION_ID = "remote-client";
const RUNTIME_SCOPE = { agent_id: "agent-1", conversation_id: "conv-1" };

const options: StartListenerOptions = {
  connectionId: CONNECTION_ID,
  wsUrl: "wss://example.test/listener",
  deviceId: "test-device",
  connectionName: CONNECTION_ID,
  onConnected: () => {},
  onDisconnected: () => {},
  onError: () => {},
};

type FakeSocket = LocalTransport & {
  sent: (ExternalToolCallRequestMessage & { event_seq: number })[];
  open: boolean;
};

function createSocket(runtime: ListenerRuntime, respond: boolean): FakeSocket {
  const socket: FakeSocket = {
    kind: "local",
    bufferedAmount: 0,
    sent: [],
    open: true,
    isOpen: () => socket.open,
    send(data: string) {
      const request: FakeSocket["sent"][number] = JSON.parse(data);
      if (request.type !== "external_tool_call_request") return;
      socket.sent.push(request);
      if (!respond) return;
      queueMicrotask(() => {
        handleExternalToolCallResponseCommand(runtime, CONNECTION_ID, {
          type: "external_tool_call_response",
          request_id: request.request_id,
          result: { content: [{ type: "text", text: "posted" }] },
        });
      });
    },
  };
  return socket;
}

async function connect(
  runtime: ListenerRuntime,
  socket: FakeSocket,
  register = true,
): Promise<void> {
  openListenerConnection({
    runtime,
    connectionId: CONNECTION_ID,
    cloudRelay: true,
    writer: socket,
    options,
  });
  await startConnectedListenerRuntime(
    runtime,
    socket,
    options,
    async () => {},
    { startHeartbeat: false, startCronScheduler: false },
  );
  if (!register) return;
  registerRuntimeExternalTools(runtime, CONNECTION_ID, RUNTIME_SCOPE, [
    {
      tools: [
        {
          name: "reply",
          description: "Reply in Slack",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
  ]);
}

function dropSocket(runtime: ListenerRuntime, socket: FakeSocket): void {
  socket.open = false;
  suspendListenerConnection(runtime, CONNECTION_ID);
}

async function callReply(toolCallId: string) {
  const prepared = await prepareToolExecutionContextForModel(
    "anthropic/claude-sonnet-4",
    {
      clientToolAllowlist: ["reply"],
      runtimeContext: {
        agentId: RUNTIME_SCOPE.agent_id,
        conversationId: RUNTIME_SCOPE.conversation_id,
      },
    },
  );
  return executeTool(
    "reply",
    {},
    { toolContextId: prepared.contextId, toolCallId },
  );
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

describe("external tool calls across a websocket reconnect", () => {
  let runtime: ListenerRuntime;

  beforeEach(() => {
    clearExternalTools();
    runtime = createRuntime();
    runtime.processServicesStarted = true;
    setActiveRuntime(runtime);
    getOrCreateConversationRuntime(
      runtime,
      RUNTIME_SCOPE.agent_id,
      RUNTIME_SCOPE.conversation_id,
    ).turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
  });

  afterEach(() => {
    stopRuntime(runtime, true);
    setActiveRuntime(null);
    clearExternalTools();
  });

  test("resends a request lost to a socket close once the new socket is ready", async () => {
    const first = createSocket(runtime, false);
    await connect(runtime, first, false);

    const contexts = [
      { client_message_id: "first", routing_context: { sender: "one" } },
    ];
    runtime.conversationRuntimes
      .values()
      .next()
      .value?.turnLifecycle.currentLease?.routingContexts.push(...contexts);
    registerRuntimeExternalTools(
      runtime,
      CONNECTION_ID,
      RUNTIME_SCOPE,
      [{ tools: [{ name: "reply", description: "Reply", parameters: {} }] }],
      undefined,
      "hash",
    );
    const call = callReply("call-reply");
    await waitFor(() => first.sent.length === 1);
    dropSocket(runtime, first);

    const second = createSocket(runtime, true);
    await connect(runtime, second, false);
    const result = await call;

    expect(result.status).toBe("success");
    expect(result.toolReturn).toBe("posted");
    expect(second.sent).toHaveLength(1);
    const [original] = first.sent;
    const [replayed] = second.sent;
    if (!original || !replayed)
      throw new Error("Missing external tool request");
    expect(replayed.event_seq).toBeGreaterThan(original.event_seq);
    expect(replayed).toEqual({ ...original, event_seq: replayed.event_seq });
    expect(second.sent[0]).toMatchObject({
      runtime: RUNTIME_SCOPE,
      routing_contexts: contexts,
    });
    expect((await callReply("after-reconnect")).status).toBe("success");
    expect(second.sent[1]?.routing_contexts).toEqual(contexts);
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });

  test.each(["clear", "cancel"] as const)(
    "rejects a pending call after its owning turn is %s during disconnect",
    async (action) => {
      const first = createSocket(runtime, false);
      await connect(runtime, first);
      const call = callReply("call-stale");
      await waitFor(() => first.sent.length === 1);
      dropSocket(runtime, first);

      const conversation = getOrCreateConversationRuntime(
        runtime,
        RUNTIME_SCOPE.agent_id,
        RUNTIME_SCOPE.conversation_id,
      );
      if (action === "clear") {
        clearConversationRuntimeState(conversation);
        conversation.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
      } else {
        conversation.turnLifecycle.requestCancellation({
          cause: "explicit_user",
        });
      }

      const second = createSocket(runtime, true);
      await connect(runtime, second);
      const result = await call;

      expect(second.sent).toHaveLength(0);
      expect(result.status).toBe("error");
      expect(String(result.toolReturn)).toContain(
        "owning turn is no longer active",
      );
      expect(runtime.pendingExternalToolCalls.size).toBe(0);
    },
  );

  test("fails a call made while the socket is down immediately", async () => {
    const first = createSocket(runtime, true);
    await connect(runtime, first);
    dropSocket(runtime, first);

    const startedAt = Date.now();
    const result = await callReply("call-while-down");

    expect(result.status).toBe("error");
    expect(String(result.toolReturn)).toContain("was not sent");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(first.sent).toHaveLength(0);
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });

  test("another cloud connection can return the pending request ID", async () => {
    const socket = createSocket(runtime, false);
    await connect(runtime, socket);
    const call = callReply("call-other");
    await waitFor(() => socket.sent.length === 1);
    openListenerConnection({
      runtime,
      cloudRelay: true,
      connectionId: "second",
      writer: createSocket(runtime, false),
      options: { ...options, connectionId: "second" },
    });
    expect(
      handleExternalToolCallResponseCommand(runtime, "second", {
        type: "external_tool_call_response",
        request_id: socket.sent[0]?.request_id ?? "",
        result: { content: [] },
      }),
    ).toBe(true);
    expect((await call).status).toBe("success");
  });

  test("a call answered on the same socket is sent exactly once", async () => {
    const socket = createSocket(runtime, true);
    await connect(runtime, socket);

    const result = await callReply("call-normal");

    expect(result.status).toBe("success");
    expect(result.toolReturn).toBe("posted");
    expect(socket.sent).toHaveLength(1);
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });
});
