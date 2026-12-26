import {
  afterEach,
  beforeAll,
  beforeEach,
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
import {
  type EnvironmentConnection,
  resolveEnvironmentConnectionId,
} from "@/backend/api/environments";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import type { LaunchSubagentCommand } from "@/types/subagent-protocol";
import { backgroundTasks } from "./process_manager";
import {
  launchRemoteExternalCodingAgent,
  REMOTE_EXTERNAL_WORKER_STOPPED,
  type SpawnRemoteFollowTask,
} from "./remote-external-coding-agent";
import { REMOTE_LAUNCH_OFFLINE_BACKOFFS_MS } from "./remote-external-worker-computer";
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

  async sync() {
    return { success: true };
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
  beforeEach(() => {
    spyOn(telemetry, "trackError").mockImplementation(() => {});
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
  });

  test("stops before contacting the destination if the source cannot read history", async () => {
    const backend = getBackend();
    spyOn(backend, "getConversationForkContext").mockRejectedValue(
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
      spyOn(backend, "getConversationForkContext").mockResolvedValue(
        '<parent_history>\n{"type":"message","role":"user","text":"Source-only context"}\n</parent_history>',
      );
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

describe("remote launch during a listener reconnect", () => {
  function launch(
    lookup: () => EnvironmentConnection,
    launchError = "App-server socket closed",
    signal?: AbortSignal,
  ) {
    const trackError = spyOn(telemetry, "trackError").mockImplementation(
      () => {},
    );
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
    const first = new DroppableComputer(new Error(launchError));
    const replacement = new DroppableComputer();
    const result = launchRemoteExternalCodingAgent(
      {
        type: "claude-code",
        computer: "build-box",
        prompt: "Continue the task",
        description: "Continue the task",
        parentScope: scope,
        signal,
      },
      {
        spawn,
        reconnectDelayMs: signal ? 60_000 : 0,
        resolveComputer: (selector) =>
          resolveEnvironmentConnectionId(selector, async () => ({
            connections: [first.lastLaunch ? lookup() : environment],
            hasNextPage: false,
          })),
        connect: async () =>
          (first.lastLaunch ? replacement : first).asClient(),
      },
    );
    return { result, first, replacement, trackError };
  }

  const offline = { ...environment, connectionId: null };

  test("reuses the request when the same connection returns after going offline", async () => {
    let offlineLookups = 3;
    const { result, first, replacement } = launch(() =>
      offlineLookups-- > 0 ? offline : environment,
    );
    expect(await result).toMatchObject({ success: true });
    expect(replacement.lastLaunch?.request_id).toBe(
      first.lastLaunch?.request_id,
    );
  });

  test("reports the offline computer after three failed retries", async () => {
    const lookup = mock(() => offline);
    const { result, replacement, trackError } = launch(lookup);
    expect(await result).toMatchObject({
      success: false,
      error: expect.stringContaining(
        'build-box disconnected during the launch: Computer "build-box" is offline',
      ),
    });
    expect(JSON.parse(trackError.mock.calls[0]?.[2] ?? "{}")).toMatchObject({
      stage: "launch_request",
      error_code: "computer_offline",
    });
    expect(REMOTE_LAUNCH_OFFLINE_BACKOFFS_MS).toEqual([250, 1_000, 3_000]);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(replacement.lastLaunch).toBeUndefined();
  });

  test("does not wait for an offline computer after another launch error", async () => {
    const lookup = mock(() => offline);
    const { result } = launch(lookup, "Launch failed");
    expect(await result).toMatchObject({ success: false });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test("cancels the offline backoff before another lookup", async () => {
    const controller = new AbortController();
    const reason = new Error("Cancelled");
    const lookup = mock(() => {
      setImmediate(() => controller.abort(reason));
      return offline;
    });
    const { result } = launch(lookup, undefined, controller.signal);
    await expect(result).rejects.toBe(reason);
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

test.each([
  ["build-box", true],
  ["cloud", false],
] as const)(
  "TaskStop ends a pending reconnect on %s when the remote confirms stopped=%j",
  async (computer, stopped) => {
    const first = new DroppableComputer();
    let connects = 0;
    const reconnecting = Promise.withResolvers<string>();
    const launched = await launchRemoteExternalCodingAgent(
      {
        type: "claude-code",
        computer,
        prompt: "Fix the bug",
        description: "Fix the bug",
        toolCallId: "call-1",
        parentScope: scope,
      },
      {
        spawn,
        reconnectDelayMs: 1,
        resolveComputer: async (computer) => ({
          connectionId: computer === environment.deviceId ? "conn-2" : "conn-1",
          environment,
        }),
        connect: (connectionId) => {
          if (connects++ === 0) return Promise.resolve(first.asClient());
          reconnecting.resolve(connectionId);
          return new Promise<AppServerClient>(() => {});
        },
      },
    );
    if (!launched.success) throw new Error(launched.error);

    first.drop();
    const target = await reconnecting.promise;

    const task = backgroundTasks.get(launched.task_id);
    const unconfirmed = await task_stop(
      { task_id: launched.task_id },
      {
        stopRemoteExternal: async () => {
          throw new Error("Connection lost");
        },
      },
    );
    expect(unconfirmed.killed).toBe(false);
    expect(task?.abortController?.signal.aborted).toBe(false);
    expect(task?.status).toBe("running");

    const result = await task_stop(
      { task_id: launched.task_id },
      {
        stopRemoteExternal: async () => ({ stopped }),
        completionTimeoutMs: 2_000,
      },
    );
    expect(result.killed).toBe(true);
    expect(task?.abortController?.signal.reason).toBe(
      REMOTE_EXTERNAL_WORKER_STOPPED,
    );
    expect(task?.status).toBe("failed");
    expect(task?.lifecycle?.outcome?.status).toBe("stopped");
    expect(task?.cleanupTimer).toBeDefined();
    expect(target).toBe("conn-2");
  },
);
