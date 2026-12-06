import { expect, test } from "bun:test";
import type {
  AppServerClient,
  AppServerDisconnectHandler,
  AppServerMessageHandler,
} from "@/app-server-client";
import { launchRemoteExternalCodingAgent } from "./remote-external-coding-agent";

test("recovers a remote worker result after a replacement socket fails to sync", async () => {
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
      computer: "worker",
      prompt: "work",
      description: "work",
      toolCallId: "call",
      parentScope,
    },
    {
      spawn: ({ deps }) => {
        void deps
          .spawnSubagentImpl("claude-code", "work", undefined, "local")
          .then(
            (result) => completion.resolve(result.report),
            completion.reject,
          );
        return { taskId: "task", outputFile: "/output", subagentId: "local" };
      },
      reconnectDelayMs: 0,
      resolveComputer: async () => ({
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
      }),
      connect: async () => {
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
                    result: "Recovered",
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
  expect(await completion.promise).toBe("Recovered");
  expect(failedSocketClosed).toBe(true);
});
