import { expect, mock, spyOn, test } from "bun:test";
import type { Conversation } from "@letta-ai/letta-client/resources/conversations/conversations";
import type WebSocket from "ws";
import { createEphemeralConversation } from "@/backend/api/ephemeral-conversations";
import { type Settings, settingsManager } from "@/settings-manager";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import type { RuntimeStartCommand } from "@/types/runtime-start-protocol";
import {
  closeListenerConnection,
  openListenerConnection,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { resolveRuntimeToolOwner } from "@/websocket/listener/external-tools";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { isRuntimeStartCommand } from "@/websocket/listener/runtime-start-validation";
import { LocalListenerTransport } from "@/websocket/listener/transport";
import { handleRuntimeStartCommand } from "./runtime-start";

function startWhileResolving(replay = async () => {}) {
  const listener = createRuntime();
  const writer = new LocalListenerTransport();
  const connectionId = "client";
  const conversationId = "conversation";
  const lookup = Promise.withResolvers<Conversation>();
  const responses: unknown[] = [];
  const replaySyncStateForRuntime = mock(replay);
  function start(options: Partial<RuntimeStartCommand>) {
    const command: RuntimeStartCommand = {
      type: "runtime_start",
      request_id: "request",
      conversation_id: conversationId,
      wait_for_replay: true,
      ...options,
    };
    expect(isRuntimeStartCommand(command)).toBe(true);
    return handleRuntimeStartCommand(command, {
      runtime: listener,
      socket: writer as unknown as WebSocket,
      connectionId,
      retrieveConversation: () => lookup.promise,
      getOrCreateScopedRuntime,
      replaySyncStateForRuntime,
      runDetachedListenerTask: (_name, task) => {
        void task();
      },
      safeSocketSend: (_socket, response) => {
        responses.push(response);
        return true;
      },
    });
  }
  return {
    listener,
    writer,
    responses,
    work: start({}),
    start,
    replaySyncStateForRuntime,
    resolve: () => lookup.resolve({ id: conversationId } as Conversation),
    open: (socket = writer) =>
      openListenerConnection({
        runtime: listener,
        connectionId,
        writer: socket,
        options: {
          connectionId,
          wsUrl: "local://client",
          connectionName: "client",
          deviceId: "device",
          onConnected() {},
          onDisconnected() {},
          onError() {},
        },
      }),
    close: () => closeListenerConnection(listener, connectionId),
  };
}

test.each(["legacy", "registered", "closed", "replaced"])(
  "runtime start with no connection at entry handles a %s writer after lookup",
  async (state) => {
    const start = startWhileResolving();
    try {
      if (state !== "legacy") start.open();
      if (state === "closed" || state === "replaced") start.close();
      if (state === "replaced") start.open(new LocalListenerTransport());
      start.resolve();
      await start.work;
      const success = state === "legacy" || state === "registered";
      expect(start.responses).toEqual([expect.objectContaining({ success })]);
      expect(start.replaySyncStateForRuntime).toHaveBeenCalledTimes(
        success ? 1 : 0,
      );
      expect(start.listener.conversationRuntimes.size).toBe(success ? 1 : 0);
    } finally {
      start.close();
    }
  },
);

test("an unregistered socket closing during lookup cannot start a runtime", async () => {
  const start = startWhileResolving();
  start.writer.isOpen = () => false;
  start.resolve();
  await start.work;
  expect(start.responses).toEqual([
    expect.objectContaining({ success: false }),
  ]);
  expect(start.listener.conversationRuntimes.size).toBe(0);
});

test("runtime start pins a late registration across replay even if its writer is reused", async () => {
  const entered = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const start = startWhileResolving(async () => {
    entered.resolve();
    await resumed.promise;
  });
  try {
    start.open();
    start.resolve();
    await entered.promise;
    start.close();
    start.open();
    resumed.resolve();
    await start.work;
    expect(start.responses).toEqual([
      expect.objectContaining({ success: false }),
    ]);
  } finally {
    resumed.resolve();
    start.close();
  }
});

test("Cloud worker creation sends the requested compaction mode", async () => {
  const restore = isolateAmbientLettaTestEnv({
    LETTA_WORKFLOW_COMPACTION_MODE: "self_compact_all",
  });
  const settings = spyOn(
    settingsManager,
    "getSettingsWithSecureTokens",
  ).mockResolvedValue({ env: {} } as Settings);
  const request = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ id: "conv-worker", agent_id: null }),
  );
  try {
    await handleRuntimeStartCommand(
      {
        type: "runtime_start",
        request_id: "start-worker",
        create_conversation: {
          body: {
            model: "openai/gpt-4o",
            system: "worker",
            is_subagent: true,
            parent_agent_id: "agent-parent",
          },
        },
      },
      {
        runtime: createRuntime(),
        socket: new LocalListenerTransport() as unknown as WebSocket,
        connectionId: "client",
        createEphemeralConversation,
        getOrCreateScopedRuntime,
        replaySyncStateForRuntime: async () => {},
        runDetachedListenerTask: () => {},
        safeSocketSend: () => true,
      },
    );
    const [url, init] = request.mock.calls[0] ?? [];
    expect(String(url)).toEndWith("/v1/conversations/ephemeral");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      compaction_settings: { mode: "self_compact_all" },
    });
  } finally {
    request.mockRestore();
    settings.mockRestore();
    restore();
  }
});

test("runtime starts preserve tools and policy only on request without replacements", async () => {
  const session = startWhileResolving();
  const scope = { agent_id: null, conversation_id: "conversation" };
  const owner = () => resolveRuntimeToolOwner(session.listener, scope);
  const tools = [
    {
      tools: [
        {
          name: "Lookup",
          description: "Look up a record",
          parameters: { type: "object" },
        },
      ],
    },
  ];
  const policy = { foreground_yield_ms: 1000 };
  const preserve = { preserve_external_tools: true };
  const registration = { external_tools: tools, tool_policy: policy };
  try {
    session.open();
    session.resolve();
    await session.work;
    await session.start(registration);
    expect(owner()).toEqual({ connectionId: "client", toolPolicy: policy });
    await session.start(preserve);
    expect(owner()).toEqual({ connectionId: "client", toolPolicy: policy });
    expect(session.responses.at(-1)).toMatchObject({
      success: true,
      preserved_external_tools: true,
    });

    await session.start({ ...preserve, external_tools: tools });
    expect(owner()).toEqual({ connectionId: "client" });
    expect(session.responses.at(-1)).not.toHaveProperty(
      "preserved_external_tools",
    );
    await session.start(preserve);
    expect(owner()).toEqual({ connectionId: "client" });
    await session.start({ ...preserve, tool_policy: policy });
    expect(owner()).toEqual({ connectionId: "client", toolPolicy: policy });
    expect(session.responses.at(-1)).not.toHaveProperty(
      "preserved_external_tools",
    );
    await session.start({ ...preserve, external_tools: [] });
    expect(owner()).toEqual({});

    await session.start(registration);
    await session.start({});
    expect(owner()).toEqual({});
    await session.start(registration);
    await session.start({ preserve_external_tools: false });
    expect(owner()).toEqual({});
  } finally {
    session.close();
  }
});
