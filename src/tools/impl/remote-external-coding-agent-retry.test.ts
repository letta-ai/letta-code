import { expect, spyOn, test } from "bun:test";
import type {
  AppServerClient,
  AppServerDisconnectHandler,
  AppServerMessageHandler,
} from "@/app-server-client";
import { settingsManager } from "@/settings-manager";
import {
  launchRemoteExternalCodingAgent,
  type RemoteExternalCodingAgentDeps,
} from "./remote-external-coding-agent";

test("recovers a remote worker result after a replacement socket fails to sync", async () => {
  await recoverResult("worker", async () => ({
    connectionId: "connection",
    environment: {
      id: "environment",
      connectionId: "connection",
      deviceId: "device",
      connectionName: "worker",
      organizationId: "org",
      podId: "pod",
      connectedAt: 1,
      lastHeartbeat: 1,
      lastSeenAt: 1,
      firstSeenAt: 1,
      metadata: { launch_subagent_notify_caller: true },
    },
  }));
});

test("recovers a cloud result when the sandbox is absent from the computer list", async () => {
  await settingsManager.initialize();
  const originalKey = process.env.LETTA_API_KEY;
  process.env.LETTA_API_KEY = "test-key";
  const controller = new AbortController();
  let connection = 0;
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    input,
  ) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/v1/conversations/")
      return Response.json({ id: "conv-worker" });
    if (path === "/v1/agents/parent/sandboxes")
      return Response.json({ deviceId: "sandbox-worker" });
    if (path === "/v1/environments/sandbox-worker")
      return Response.json({
        id: "environment",
        deviceId: "sandbox-worker",
        connectionId: `connection-${++connection}`,
        lastHeartbeat: Date.now(),
        metadata: { launch_subagent_notify_caller: true },
      });
    controller.abort();
    return Response.json({ connections: [], hasNextPage: false });
  }) as typeof globalThis.fetch);
  try {
    await recoverResult("cloud", undefined, controller.signal);
  } finally {
    fetch.mockRestore();
    if (originalKey === undefined) delete process.env.LETTA_API_KEY;
    else process.env.LETTA_API_KEY = originalKey;
  }
});

async function recoverResult(
  computer: string,
  resolveComputer?: RemoteExternalCodingAgentDeps["resolveComputer"],
  signal?: AbortSignal,
) {
  const parentScope = { agentId: "parent", conversationId: "conversation" };
  const runtime = {
    agent_id: parentScope.agentId,
    conversation_id: parentScope.conversationId,
  };
  const completion = Promise.withResolvers<string>();
  let drop: AppServerDisconnectHandler | undefined;
  let connections = 0;
  let failedSocketClosed = false;

  const launched = await launchRemoteExternalCodingAgent(
    {
      type: "claude-code",
      computer,
      prompt: "work",
      description: "work",
      toolCallId: "call",
      parentScope,
    },
    {
      spawn: ({ deps }) => {
        void deps
          .spawnSubagentImpl("claude-code", "work", undefined, "local", signal)
          .then(
            (result) => completion.resolve(result.report),
            completion.reject,
          );
        return { taskId: "task", outputFile: "/output", subagentId: "local" };
      },
      reconnectDelayMs: 0,
      resolveComputer,
      connect: async (connectionId) => {
        const attempt = ++connections;
        let receive: AppServerMessageHandler | undefined;
        return {
          onMessage: (handler: AppServerMessageHandler) => {
            receive = handler;
            return () => {
              receive = undefined;
            };
          },
          onDisconnect: (handler: AppServerDisconnectHandler) => {
            if (attempt === 1) drop = handler;
            return () => {};
          },
          launchSubagent: async () => ({ success: true }),
          close: () => {
            if (attempt === 2) failedSocketClosed = true;
          },
          sync: async () => {
            if (attempt === 2) throw new Error("sync timed out");
            receive?.(
              {
                type: "update_subagent_state",
                event_seq: 1,
                emitted_at: new Date().toISOString(),
                idempotency_key: "completed",
                runtime,
                subagents: [
                  {
                    subagent_id: "remote",
                    subagent_type: "claude-code",
                    description: "work",
                    status: "completed",
                    agent_url: null,
                    tool_call_id: "call",
                    start_time: 0,
                    tool_calls: [],
                    total_tokens: 0,
                    duration_ms: 0,
                    result: `Recovered from ${connectionId}`,
                  },
                ],
              },
              "control",
            );
            return { success: true };
          },
        } as unknown as AppServerClient;
      },
    },
  );
  expect(launched.success).toBe(true);
  drop?.({ channel: "control", event: { code: 1013 } });
  expect(await completion.promise).toBe(
    computer === "cloud"
      ? "Recovered from connection-3"
      : "Recovered from connection",
  );
  expect(failedSocketClosed).toBe(true);
}
