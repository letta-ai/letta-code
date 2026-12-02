import {
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { clearAllSubagents } from "@/agent/subagent-state";
import type {
  AppServerClient,
  AppServerDisconnectHandler,
  AppServerMessageHandler,
} from "@/app-server-client";
import { getBackend } from "@/backend";
import type { EnvironmentConnection } from "@/backend/api/environments";
import { settingsManager } from "@/settings-manager";
import type { LaunchSubagentCommand } from "@/types/subagent-protocol";
import { backgroundTasks } from "./process_manager";
import {
  launchRemoteExternalCodingAgent,
  type SpawnRemoteFollowTask,
} from "./remote-external-coding-agent";
import { spawnBackgroundSubagentTask } from "./task";
import { task_stop } from "./task-stop";

const scope = { agentId: "agent-parent", conversationId: "conv-parent" };
const runtime = {
  agent_id: scope.agentId,
  conversation_id: scope.conversationId,
};

class DroppableComputer {
  private readonly messageHandlers = new Set<AppServerMessageHandler>();
  private readonly disconnectHandlers = new Set<AppServerDisconnectHandler>();

  constructor(private readonly launchError?: Error) {}

  asClient(): AppServerClient {
    return this as unknown as AppServerClient;
  }

  onMessage(handler: AppServerMessageHandler) {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onDisconnect(handler: AppServerDisconnectHandler) {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }

  sendRaw() {}

  lastLaunch?: LaunchSubagentCommand;

  async launchSubagent(command: LaunchSubagentCommand) {
    this.lastLaunch = command;
    if (this.launchError) throw this.launchError;
    return {
      type: "launch_subagent_response",
      request_id: command.request_id,
      runtime,
      success: true,
      task_id: "remote-task",
      output_file: "/remote/out",
      agent_id: "claude_11111111-1111-4111-8111-111111111111",
      conversation_id: null,
    };
  }

  close() {}

  drop() {
    for (const handler of this.disconnectHandlers)
      handler({ channel: "control", event: { code: 1006 } });
  }
}

const environment = {
  id: "env-1",
  connectionId: "conn-1",
  deviceId: "device-1",
  connectionName: "build-box",
  organizationId: "org-1",
  podId: "pod-1",
  connectedAt: 1,
  lastHeartbeat: Date.now(),
  lastSeenAt: 1,
  firstSeenAt: 1,
  metadata: { launch_subagent_notify_caller: true, subagent_message: true },
} satisfies EnvironmentConnection;

const spawn: SpawnRemoteFollowTask = (args) =>
  spawnBackgroundSubagentTask({
    ...args,
    deps: {
      ...args.deps,
      addToMessageQueueImpl: () => {},
      copyGitHubPullRequestTagsImpl: async () => {},
      runSubagentStopHooksImpl: async () => ({
        blocked: false,
        errored: false,
        feedback: [],
        results: [],
      }),
    },
  });

beforeAll(() => settingsManager.initialize());

afterEach(async () => {
  mock.restore();
  const tasks = [...backgroundTasks.values()];
  for (const task of tasks) task.abortController?.abort();
  await Promise.all(tasks.map((task) => task.completion));
  backgroundTasks.clear();
  clearAllSubagents();
});

describe("remote fork context", () => {
  test.each([
    ["modern", { external_fork_context: true }],
    ["legacy", {}],
  ] as const)(
    "sends source history to a %s listener without requesting a read",
    async (_name, metadata) => {
      const backend = getBackend();
      spyOn(backend, "retrieveConversation").mockRejectedValue(
        new Error("No context IDs"),
      );
      const note = "Source-only context";
      const list = spyOn(backend, "listConversationMessages").mockResolvedValue(
        {
          getPaginatedItems: () => [
            { id: "message-1", message_type: "user_message", content: note },
          ],
        } as Awaited<ReturnType<typeof backend.listConversationMessages>>,
      );
      const destination = new DroppableComputer();
      const result = await launchRemoteExternalCodingAgent(
        {
          type: "claude-code",
          computer: "build-box",
          prompt: "Continue the task",
          forkContext: true,
          description: "Continue the task",
          parentScope: scope,
        },
        {
          spawn,
          resolveComputer: async () => ({
            connectionId: "conn-1",
            environment: {
              ...environment,
              metadata: { ...environment.metadata, ...metadata },
            },
          }),
          connect: async () => destination.asClient(),
        },
      );
      expect(result.success).toBe(true);
      expect(list.mock.calls[0]?.[0]).toBe(scope.conversationId);
      expect(destination.lastLaunch?.args.prompt).toContain(note);
      expect(destination.lastLaunch?.args.prompt).toContain(
        "Continue the task",
      );
      expect(destination.lastLaunch?.args).toMatchObject(
        "external_fork_context" in metadata
          ? { harness: "claude-code", fork_context: false }
          : { subagent_type: "claude-code" },
      );
    },
  );

  test("stops before contacting the destination if the source cannot read history", async () => {
    const backend = getBackend();
    spyOn(backend, "retrieveConversation").mockRejectedValue(new Error("403"));
    spyOn(backend, "listConversationMessages").mockRejectedValue(
      new Error("403"),
    );
    const connect = mock(async () => new DroppableComputer().asClient());
    const result = await launchRemoteExternalCodingAgent(
      {
        type: "claude-code",
        computer: "build-box",
        prompt: "Continue the task",
        forkContext: true,
        description: "Continue the task",
        parentScope: scope,
      },
      {
        spawn,
        resolveComputer: async () => ({
          connectionId: "conn-1",
          environment: {
            ...environment,
            metadata: { ...environment.metadata, external_fork_context: true },
          },
        }),
        connect,
      },
    );
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("403"),
    });
    expect(connect).not.toHaveBeenCalled();
  });

  test.each([
    ["conn-2", "env-2", environment.deviceId],
    ["conn-1", "env-2", environment.deviceId],
    ["conn-1", environment.id, "device-2"],
  ])(
    "does not resend source history after resolving %s, %s, %s",
    async (connectionId, id, deviceId) => {
      const backend = getBackend();
      spyOn(backend, "retrieveConversation").mockRejectedValue(
        new Error("No context IDs"),
      );
      spyOn(backend, "listConversationMessages").mockResolvedValue({
        getPaginatedItems: () => [
          {
            id: "message-1",
            message_type: "user_message",
            content: "Source-only context",
          },
        ],
      } as Awaited<ReturnType<typeof backend.listConversationMessages>>);
      const selected = new DroppableComputer(
        new Error("App-server socket closed"),
      );
      const replacement = new DroppableComputer();
      const connect = mock(async (connectionId: string) =>
        (connectionId === "conn-1" ? selected : replacement).asClient(),
      );
      const resolveComputer = mock(async (selector: string) =>
        selector === "build-box"
          ? { connectionId: "conn-1", environment }
          : { connectionId, environment: { ...environment, id, deviceId } },
      );
      const result = await launchRemoteExternalCodingAgent(
        {
          type: "claude-code",
          computer: "build-box",
          prompt: "Continue the task",
          forkContext: true,
          description: "Continue the task",
          parentScope: scope,
        },
        { spawn, resolveComputer, connect },
      );
      expect(resolveComputer.mock.calls.map(([selector]) => selector)).toEqual([
        "build-box",
        environment.deviceId,
      ]);
      expect(result.success).toBe(false);
      expect(selected.lastLaunch?.args.prompt).toContain("Source-only context");
      expect(connect).toHaveBeenCalledTimes(1);
    },
  );
});

describe("TaskStop while a remote follower is reconnecting", () => {
  test("abort wakes a reconnect that never settles", async () => {
    const first = new DroppableComputer();
    let connects = 0;
    const reconnecting = Promise.withResolvers<void>();
    const launched = await launchRemoteExternalCodingAgent(
      {
        type: "claude-code",
        computer: "build-box",
        prompt: "Fix the bug",
        description: "Fix the bug",
        toolCallId: "call-1",
        parentScope: scope,
      },
      {
        spawn,
        reconnectDelayMs: 1,
        resolveComputer: async () => ({
          connectionId: "conn-1",
          environment,
        }),
        connect: () => {
          if (connects++ === 0) return Promise.resolve(first.asClient());
          reconnecting.resolve();
          return new Promise<AppServerClient>(() => {});
        },
      },
    );
    if (!launched.success) throw new Error(launched.error);

    first.drop();
    await reconnecting.promise;

    const result = await task_stop(
      { task_id: launched.task_id },
      {
        stopRemoteExternal: async () => ({ stopped: true }),
        completionTimeoutMs: 2_000,
      },
    );
    expect(result).toEqual({
      killed: true,
      output: "Stopped the remote external subagent",
    });
    expect(backgroundTasks.get(launched.task_id)?.status).toBe("failed");
  });
});
