import { expect, mock, spyOn, test } from "bun:test";
import type { Conversation } from "@letta-ai/letta-client/resources/conversations/conversations";
import type WebSocket from "ws";
import { createEphemeralConversation } from "@/backend/api/ephemeral-conversations";
import { type Settings, settingsManager } from "@/settings-manager";
import { isolateAmbientLettaTestEnv } from "@/test-utils/test-process-env";
import {
  closeListenerConnection,
  openListenerConnection,
} from "@/websocket/listener/connection";
import { getOrCreateScopedRuntime } from "@/websocket/listener/conversation-runtime";
import { createRuntime } from "@/websocket/listener/lifecycle";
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
  const work = handleRuntimeStartCommand(
    {
      type: "runtime_start",
      request_id: "request",
      conversation_id: conversationId,
      wait_for_replay: true,
    },
    {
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
    },
  );
  return {
    listener,
    writer,
    responses,
    work,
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

test("Cloud worker creation sends the worker override instead of the parent mode", async () => {
  const restore = isolateAmbientLettaTestEnv({
    LETTA_COMPACTION_MODE: "self_compact_sliding_window",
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
