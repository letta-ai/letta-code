import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { executeApprovalBatch } from "@/agent/approval-execution";
import {
  clearExternalTools,
  executeTool,
  getExecutionContextById,
  prepareToolExecutionContextForModel,
} from "@/tools/manager";
import type { ExternalToolCallRequestMessage } from "@/types/protocol_v2";
import {
  closeListenerConnection,
  inlineToolOwner,
  markListenerConnectionInitialized,
  openListenerConnection,
  suspendListenerConnection,
} from "@/websocket/listener/connection";
import {
  bindInlineExternalTools,
  handleExternalToolCallResponseCommand,
  installExternalToolBridge,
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

function createSocket(
  runtime: ListenerRuntime,
  respond: boolean | ((request: ExternalToolCallRequestMessage) => void),
): FakeSocket {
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
      if (typeof respond === "function") return respond(request);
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
): Promise<void> {
  openListenerConnection({
    runtime,
    connectionId: CONNECTION_ID,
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

  test("overlaps opted-in calls, routes reversed responses and serializes other calls", async () => {
    const pending: ExternalToolCallRequestMessage[] = [];
    const batches: string[][] = [];
    const socket = createSocket(runtime, (request) => {
      pending.push(request);
      if (pending.length > 1) return;
      queueMicrotask(() => {
        batches.push(pending.map((call) => call.tool_call_id).sort());
        for (const call of pending.splice(0).reverse()) {
          handleExternalToolCallResponseCommand(runtime, CONNECTION_ID, {
            type: "external_tool_call_response",
            request_id: call.request_id,
            result: { content: [{ type: "text", text: call.tool_call_id }] },
          });
        }
      });
    });
    await connect(runtime, socket);
    const definition = { description: "test", parameters: { type: "object" } };
    registerRuntimeExternalTools(runtime, CONNECTION_ID, RUNTIME_SCOPE, [
      {
        tools: [
          {
            ...definition,
            name: "lookup",
            parallel_safe: true,
            foreground_yield_ms: 12000,
          },
          { ...definition, name: "write" },
          { ...definition, name: "Read", parallel_safe: false },
        ],
      },
    ]);
    const { contextId } = await prepareToolExecutionContextForModel(undefined, {
      runtimeContext: {
        agentId: RUNTIME_SCOPE.agent_id,
        conversationId: RUNTIME_SCOPE.conversation_id,
      },
    });
    const calls = ["write", "Read", "lookup", "lookup"].map(
      (toolName, index) => ({
        type: "approve" as const,
        approval: { toolCallId: `call-${index}`, toolName, toolArgs: "{}" },
      }),
    );
    const results = await executeApprovalBatch(calls, undefined, {
      toolContextId: contextId,
    });
    expect(batches).toEqual([["call-0", "call-2", "call-3"], ["call-1"]]);
    expect(
      results.map((result) => result.type === "tool" && result.tool_return),
    ).toEqual(["call-0", "call-1", "call-2", "call-3"]);
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });

  async function prepareReply(reconnectTimeoutMs?: number) {
    const first = createSocket(runtime, false);
    await connect(runtime, first);
    installExternalToolBridge(runtime, { reconnectTimeoutMs });
    const { contextId } = await prepareToolExecutionContextForModel(undefined, {
      runtimeContext: {
        agentId: RUNTIME_SCOPE.agent_id,
        conversationId: RUNTIME_SCOPE.conversation_id,
      },
    });
    const context = getExecutionContextById(contextId);
    const tool = context?.externalTools.get("reply");
    const execute = context?.externalExecutor;
    if (!tool || !execute) throw new Error("Missing reply executor");
    dropSocket(runtime, first);
    return (signal?: AbortSignal) =>
      execute("call-new", "reply", {}, { tool, signal });
  }

  test("a replacement connection cannot receive a previous inline tool call or inherit its hash", async () => {
    const conversation = getOrCreateConversationRuntime(
      runtime,
      RUNTIME_SCOPE.agent_id,
      RUNTIME_SCOPE.conversation_id,
    );
    const open = () => {
      const writer = createSocket(runtime, true);
      openListenerConnection({
        runtime,
        connectionId: CONNECTION_ID,
        writer,
        options,
      });
      markListenerConnectionInitialized(runtime, CONNECTION_ID);
      return writer;
    };
    const bind = () =>
      bindInlineExternalTools(conversation, {
        connectionId: CONNECTION_ID,
        inlineToolOwner: inlineToolOwner(runtime, CONNECTION_ID),
        externalTools: {
          hash: "v1",
          tools: [
            {
              name: "lookup",
              description: "Look up a record",
              parameters: { type: "object" },
            },
          ],
        },
      });
    open();
    installExternalToolBridge(runtime);
    const inlineExternalTools = bind();
    expect(bind()).toBe(inlineExternalTools);
    const { contextId } = await prepareToolExecutionContextForModel(undefined, {
      inlineExternalTools: inlineExternalTools?.tools,
      runtimeContext: {
        agentId: conversation.agentId,
        conversationId: conversation.conversationId,
      },
    });
    const lease = conversation.turnLifecycle.currentLease;
    if (!lease) throw new Error("Missing turn lease");
    conversation.turnLifecycle.ownToolExecutionContext(lease, contextId);
    const context = getExecutionContextById(contextId);
    const tool = context?.externalTools.get("lookup");
    if (!tool || !context?.externalExecutor)
      throw new Error("Missing lookup executor");
    closeListenerConnection(runtime, CONNECTION_ID);
    const replacement = open();
    expect(bind()?.tools.get("lookup")).not.toBe(tool);
    await expect(
      context.externalExecutor("call-old", "lookup", {}, { tool }),
    ).rejects.toThrow("not connected");
    expect(replacement.sent).toHaveLength(0);
  });

  test("dispatches calls started during suspension and startup once initialized", async () => {
    const reply = await prepareReply();
    const suspended = reply();
    const second = createSocket(runtime, true);
    openListenerConnection({
      runtime,
      connectionId: CONNECTION_ID,
      writer: second,
      options,
    });
    const starting = reply();
    expect(second.sent).toHaveLength(0);
    markListenerConnectionInitialized(runtime, CONNECTION_ID);
    await Promise.all([suspended, starting]);
    expect(second.sent).toHaveLength(2);
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });

  test.each(["abort", "replace turn", "close", "unregister", "stop"] as const)(
    "abandons an unsent call during suspension on %s",
    async (action) => {
      const reply = await prepareReply();
      const controller = new AbortController();
      const call = reply(controller.signal);
      if (action === "abort") controller.abort();
      if (action === "replace turn") {
        const conversation = getOrCreateConversationRuntime(
          runtime,
          RUNTIME_SCOPE.agent_id,
          RUNTIME_SCOPE.conversation_id,
        );
        clearConversationRuntimeState(conversation);
        conversation.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
      }
      if (action === "unregister")
        registerRuntimeExternalTools(runtime, CONNECTION_ID, RUNTIME_SCOPE, []);
      if (action === "stop") stopRuntime(runtime, true);
      if (action === "close") closeListenerConnection(runtime, CONNECTION_ID);
      const second = createSocket(runtime, true);
      if (action !== "stop" && action !== "unregister")
        await connect(runtime, second);
      await expect(call).rejects.toThrow();
      expect(second.sent).toHaveLength(0);
      expect(runtime.pendingExternalToolCalls.size).toBe(0);
    },
  );

  test("expires the reconnect wait without queuing a request", async () => {
    const reply = await prepareReply(1);
    await expect(reply()).rejects.toThrow(
      "External tool controller is not connected",
    );
    expect(runtime.pendingExternalToolCalls.size).toBe(0);
  });

  test("resends a request lost to a socket close once the new socket is ready", async () => {
    const first = createSocket(runtime, false);
    await connect(runtime, first);

    const call = callReply("call-reply");
    await waitFor(() => first.sent.length === 1);
    dropSocket(runtime, first);

    const second = createSocket(runtime, true);
    await connect(runtime, second);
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
});
