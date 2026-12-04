import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type AppServerClient,
  AppServerRequestTimeoutError,
} from "@/app-server-client";
import type { EnvironmentMetadata } from "@/backend/api/environments";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import { launchRemoteExternalCodingAgent } from "./remote-external-coding-agent";

const originalApiKey = process.env.LETTA_API_KEY;
const originalBaseUrl = process.env.LETTA_BASE_URL;

afterEach(() => {
  mock.restore();
  if (originalApiKey === undefined) delete process.env.LETTA_API_KEY;
  else process.env.LETTA_API_KEY = originalApiKey;
  if (originalBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
  else process.env.LETTA_BASE_URL = originalBaseUrl;
});

const cloudResolutionCases: {
  parent: string;
  status: number;
  attempts: number;
  connects: boolean;
  sandboxStatus?: number;
  sandboxError?: { errorCode: string; message: string };
  expectedDenial?: boolean;
  pollStatus?: number;
  offline?: boolean;
  errorCode?: string;
  httpStatus?: number;
}[] = [
  { parent: "conv-parent", status: 200, attempts: 1, connects: true },
  { parent: "conv-parent", status: 403, attempts: 2, connects: true },
  { parent: "default", status: 200, attempts: 1, connects: true },
  { parent: "default", status: 403, attempts: 1, connects: false },
  { parent: "conv-parent", status: 400, attempts: 1, connects: false },
  { parent: "conv-parent", status: 403, attempts: 2, connects: false },
  {
    parent: "default",
    status: 200,
    attempts: 1,
    connects: false,
    sandboxStatus: 403,
    sandboxError: {
      errorCode: "SANDBOX_SIZE_CHOICE_DISABLED",
      message: "Selecting sandbox size is not supported on this org.",
    },
    expectedDenial: true,
  },
  {
    parent: "default",
    status: 200,
    attempts: 1,
    connects: false,
    sandboxStatus: 403,
    sandboxError: { errorCode: "FORBIDDEN", message: "Forbidden" },
    errorCode: "cloud_sandbox_create_failed",
    httpStatus: 403,
  },
  {
    parent: "default",
    status: 200,
    attempts: 1,
    connects: false,
    sandboxStatus: 503,
    errorCode: "cloud_sandbox_create_failed",
    httpStatus: 503,
  },
  {
    parent: "default",
    status: 200,
    attempts: 1,
    connects: false,
    pollStatus: 404,
    errorCode: "cloud_sandbox_register_timeout",
    httpStatus: 404,
  },
  {
    parent: "default",
    status: 200,
    attempts: 1,
    connects: false,
    offline: true,
    errorCode: "cloud_sandbox_online_timeout",
  },
];

test.each(cloudResolutionCases)(
  "cloud worker resolution and conversation authorization fallback (%j)",
  async (options) => {
    await settingsManager.initialize();
    process.env.LETTA_API_KEY = "test-key";
    process.env.LETTA_BASE_URL = "https://api.example.test";
    const trackError = spyOn(telemetry, "trackError").mockImplementation(
      () => {},
    );
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
    const bodies: unknown[] = [];
    let now = Date.now();
    spyOn(Date, "now").mockImplementation(() => now);
    const fetch = (async (input, init) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(input.toString(), init);
      const path = new URL(request.url).pathname;
      if (path === "/v1/conversations/") {
        bodies.push(await request.json());
        if (
          options.status !== 200 &&
          (bodies.length === 1 || !options.connects)
        )
          return Response.json(
            { detail: "Not authorized" },
            { status: options.status },
          );
        return Response.json({ id: "conv-worker" });
      }
      if (path === "/v1/agents/agent-parent/sandboxes") {
        expect(await request.json()).toEqual({
          conversationId: "conv-worker",
          wait_for_clones: true,
        });
        if (options.sandboxStatus)
          return Response.json(
            options.sandboxError ?? { detail: "private: 418" },
            { status: options.sandboxStatus },
          );
        return Response.json({
          deviceId: "device-worker",
          connectionName: "worker: 418",
        });
      }
      if (path === "/v1/environments/device-worker") {
        now += 180_000;
        if (options.pollStatus)
          return Response.json(
            { detail: "private: 418" },
            { status: options.pollStatus },
          );
        return Response.json({
          connectionId: options.offline ? null : "conn-worker",
          lastHeartbeat: Date.now(),
          metadata: { launch_subagent_notify_caller: true },
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof globalThis.fetch;
    spyOn(globalThis, "fetch").mockImplementation(fetch);
    const connect = mock(async () => {
      throw new Error("Reached worker");
    });
    const result = await launchRemoteExternalCodingAgent(
      {
        type: "codex",
        computer: "cloud",
        prompt: "Fix the bug",
        description: "Fix the bug",
        parentScope: {
          agentId: "agent-parent",
          conversationId: options.parent,
        },
      },
      {
        spawn: () => {
          throw new Error("Unexpected follow task");
        },
        connect,
      },
    );
    expect(bodies).toEqual([
      {
        hidden: true,
        ...(options.parent !== "default"
          ? { parent_conversation_id: options.parent }
          : {}),
      },
      ...(options.attempts === 2 ? [{ hidden: true }] : []),
    ]);
    expect(connect).toHaveBeenCalledTimes(options.connects ? 1 : 0);
    if (options.connects) {
      expect(connect).toHaveBeenCalledWith("conn-worker", {
        agentId: "agent-parent",
        conversationId: options.parent,
      });
      expect(result).toEqual({
        success: false,
        error: "Can't reach cloud: Reached worker",
      });
    } else if (options.expectedDenial && options.sandboxError) {
      expect(result).toEqual({
        success: false,
        error: options.sandboxError.message,
      });
      expect(trackError).not.toHaveBeenCalled();
    } else {
      expect(trackError.mock.calls).toEqual([
        [
          "external_worker_launch_failed",
          "External worker launch failed",
          JSON.stringify({
            stage: "resolve_computer",
            harness: "codex",
            error_code: options.errorCode ?? "cloud_conversation_create_failed",
            agent_id: "agent-parent",
            conversation_id: options.parent,
          }),
          {
            httpStatus: options.errorCode ? options.httpStatus : options.status,
            omitDebugLogTail: true,
          },
        ],
      ]);
    }
  },
);

test.each([
  ["an older listener", { lettaCodeVersion: "0.34.59" }, false],
  ["a listener at 0.34.84", { lettaCodeVersion: "0.34.84" }, true],
  [
    "a listener advertising support",
    {
      lettaCodeVersion: "0.34.59",
      launch_subagent_reasoning_effort: true,
    },
    true,
  ],
] satisfies [string, EnvironmentMetadata, boolean][])(
  "launches with compatible reasoning effort args for %s",
  async (_listener, metadata, supportsReasoningEffort) => {
    const launchSubagent = mock<
      AppServerClient["launchSubagent"]
    >().mockResolvedValue({
      type: "launch_subagent_response",
      request_id: "launch-request",
      success: true,
      task_id: "remote-task",
      output_file: "/remote/output",
      agent_id: null,
      conversation_id: null,
    });
    const client = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
      launchSubagent,
    } as unknown as AppServerClient;
    const result = await launchRemoteExternalCodingAgent(
      {
        type: "codex",
        computer: "worker",
        prompt: "Fix the bug",
        description: "Fix the bug",
        reasoningEffort: "high",
        parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      },
      {
        resolveComputer: async () => ({
          connectionId: "conn-worker",
          environment: {
            id: "env-worker",
            deviceId: "device-worker",
            connectionId: "conn-worker",
            connectionName: "worker",
            organizationId: "org-example",
            podId: "pod-example",
            connectedAt: 1,
            lastHeartbeat: 1,
            lastSeenAt: 1,
            firstSeenAt: 1,
            metadata: { launch_subagent_notify_caller: true, ...metadata },
          },
        }),
        connect: async () => client,
        spawn: () => ({
          taskId: "local-task",
          outputFile: "/local/output",
          subagentId: "local-subagent",
        }),
      },
    );

    expect(result.success).toBe(true);
    expect(launchSubagent).toHaveBeenCalledTimes(1);
    const args = launchSubagent.mock.calls[0]?.[0].args;
    if (supportsReasoningEffort) {
      expect(args).toHaveProperty("reasoning_effort", "high");
    } else {
      expect(args).not.toHaveProperty("reasoning_effort");
    }
  },
);

test.each([200, 404])(
  "cloud launch retry looks up the same sandbox by device ID (HTTP %i)",
  async (status) => {
    await settingsManager.initialize();
    process.env.LETTA_API_KEY = "test-key";
    process.env.LETTA_BASE_URL = "https://api.example.test";
    spyOn(telemetry, "trackError").mockImplementation(() => {});
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
    const environment = {
      id: "env-worker",
      deviceId: "sandbox-worker",
      connectionId: "conn-original",
      connectionName: "worker",
      organizationId: "org-example",
      podId: "pod-example",
      connectedAt: 1,
      lastHeartbeat: Date.now(),
      lastSeenAt: 1,
      firstSeenAt: 1,
      metadata: {
        launch_subagent_notify_caller: true,
        lettaCodeVersion: "0.34.84",
      },
    };
    const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
      input,
    ) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/v1/environments/sandbox-worker") {
        return status === 200
          ? Response.json({ ...environment, connectionId: "conn-new" })
          : Response.json({ detail: "Sandbox not found" }, { status });
      }
      return Response.json({ connections: [], hasNextPage: false });
    }) as typeof globalThis.fetch);
    const launchSubagent = mock(
      async (_command: Parameters<AppServerClient["launchSubagent"]>[0]) => ({
        success: true,
        task_id: "remote-task",
        output_file: "/remote/output",
      }),
    ).mockRejectedValueOnce(new Error("Launch socket closed"));
    const client = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
      launchSubagent,
    } as unknown as AppServerClient;
    const connect = mock(async (_connectionId: string) => client);
    const result = await launchRemoteExternalCodingAgent(
      {
        type: "codex",
        reasoningEffort: "xhigh",
        computer: "cloud",
        prompt: "Fix the bug",
        description: "Fix the bug",
        parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      },
      {
        resolveComputer: async (selector) => {
          if (selector !== "cloud") throw new Error("Computer not found");
          return { connectionId: environment.connectionId, environment };
        },
        connect,
        spawn: () => ({
          taskId: "local-task",
          outputFile: "/local/output",
          subagentId: "local-subagent",
        }),
      },
    );

    if (status === 200) {
      expect(result.success).toBe(true);
      expect(launchSubagent).toHaveBeenCalledTimes(2);
      const [first, retry] = launchSubagent.mock.calls;
      expect(first?.[0].args.reasoning_effort).toBe("xhigh");
      expect(retry?.[0].args.reasoning_effort).toBe("xhigh");
      expect(retry?.[0].request_id).not.toBe(first?.[0].request_id);
      expect(retry?.[0].tool_call_id).toBe(first?.[0].tool_call_id);
      expect(connect.mock.calls.map(([id]) => id)).toEqual([
        "conn-original",
        "conn-new",
      ]);
    } else {
      expect(result).toEqual({
        success: false,
        error: "Couldn't launch codex on cloud: Launch socket closed",
      });
      expect(launchSubagent).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(1);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://api.example.test/v1/environments/sandbox-worker",
    );
  },
);

const launchRecoveryScenarios = [
  "empty",
  "completed",
  "timeout without snapshot",
  "timeout with snapshot",
  "timeout with interrupted sync and snapshot",
  "sync closes",
  "replay closes",
  "sync retries exhausted",
  "snapshot before disconnect",
];

test.each(launchRecoveryScenarios)(
  "same-connection launch recovery with %s",
  async (scenario) => {
    const trackError = spyOn(telemetry, "trackError").mockImplementation(
      () => {},
    );
    const timedOut = scenario.startsWith("timeout");
    const syncCloses =
      scenario === "sync closes" ||
      scenario === "timeout with interrupted sync and snapshot";
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
    const runtime = {
      agent_id: "agent-parent",
      conversation_id: "conv-parent",
    };
    const toolCallId = "launch-tool-call";
    const transport = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: mock(() => {}),
    };
    const socketClosed = new Error("App-server socket closed");
    const firstLaunch = mock<AppServerClient["launchSubagent"]>(
      async ({ request_id }) => {
        if (scenario === "snapshot before disconnect") emitSnapshot();
        if (timedOut)
          throw new AppServerRequestTimeoutError(request_id ?? "launch");
        throw socketClosed;
      },
    );
    const retryLaunch = mock<
      AppServerClient["launchSubagent"]
    >().mockResolvedValue({
      type: "launch_subagent_response",
      request_id: "retry-response",
      success: true,
      task_id: "remote-task",
      output_file: "/remote/output",
      agent_id: null,
      conversation_id: null,
    });
    let onMessage: Parameters<AppServerClient["onMessage"]>[0] | undefined;
    const emitSnapshot = () => {
      onMessage?.(
        {
          type: "update_subagent_state",
          event_seq: 1,
          emitted_at: "2026-01-01T00:00:00.000Z",
          idempotency_key: "launch-replay",
          runtime,
          subagents: [
            {
              subagent_id: "existing-worker",
              subagent_type: "codex",
              description: "Worker task",
              status: "completed",
              agent_url: null,
              tool_call_id: toolCallId,
              start_time: 1,
              tool_calls: [],
              total_tokens: 0,
              duration_ms: 5,
            },
          ],
        },
        "control",
      );
    };
    let syncAttempts = 0;
    const sync = mock<AppServerClient["sync"]>(async () => {
      syncAttempts++;
      if (
        scenario === "sync retries exhausted" ||
        (syncCloses && syncAttempts === 1)
      )
        throw socketClosed;
      if (
        scenario === "completed" ||
        scenario === "timeout with snapshot" ||
        syncAttempts === 2
      )
        emitSnapshot();
      return {
        type: "sync_response",
        runtime,
        request_id: "sync",
        success: true,
      };
    });
    if (scenario === "replay closes")
      retryLaunch.mockRejectedValueOnce(socketClosed);
    const onClientMessage: AppServerClient["onMessage"] = (listener) => {
      onMessage = listener;
      return () => {
        onMessage = undefined;
      };
    };
    const connect = mock(
      async (_id: string) =>
        ({
          ...transport,
          launchSubagent: retryLaunch,
          sync,
          onMessage: onClientMessage,
        }) as unknown as AppServerClient,
    ).mockResolvedValueOnce({
      ...transport,
      launchSubagent: firstLaunch,
      onMessage: onClientMessage,
    } as unknown as AppServerClient);
    const spawn = mock(() => ({
      taskId: "local-task",
      outputFile: "/local/output",
      subagentId: "local-subagent",
    }));

    const result = await launchRemoteExternalCodingAgent(
      {
        type: "codex",
        computer: "worker",
        prompt: "Do the work",
        description: "Worker task",
        parentScope: {
          agentId: runtime.agent_id,
          conversationId: runtime.conversation_id,
        },
        toolCallId,
      },
      {
        resolveComputer: async () => ({
          connectionId: "conn-worker",
          environment: {
            id: "env-worker",
            deviceId: "device-worker",
            connectionId: "conn-worker",
            connectionName: "worker",
            organizationId: "org-example",
            podId: "pod-example",
            connectedAt: 1,
            lastHeartbeat: 1,
            lastSeenAt: 1,
            firstSeenAt: 1,
            metadata: { launch_subagent_notify_caller: true },
          },
        }),
        connect,
        reconnectDelayMs: 0,
        spawn,
      },
    );

    if (scenario === "timeout without snapshot") {
      const requestId = firstLaunch.mock.calls[0]?.[0].request_id;
      expect(result).toEqual({
        success: false,
        error: `Couldn't launch codex on worker: Timed out waiting for ${requestId}`,
      });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(trackError).toHaveBeenCalledTimes(1);
      expect(trackError.mock.calls[0]?.[0]).toBe(
        "external_worker_launch_failed",
      );
      expect(JSON.parse(trackError.mock.calls[0]?.[2] ?? "{}")).toMatchObject({
        stage: "launch_request",
        error_code: "launch_timeout",
        tool_call_id: toolCallId,
      });
      expect(spawn).not.toHaveBeenCalled();
    } else if (scenario === "sync retries exhausted") {
      expect(result).toEqual({
        success: false,
        error: "Couldn't launch codex on worker: App-server socket closed",
      });
      expect(connect).toHaveBeenCalledTimes(4);
      expect(sync).toHaveBeenCalledTimes(3);
      expect(transport.close).toHaveBeenCalledTimes(4);
      expect(spawn).not.toHaveBeenCalled();
    } else {
      const retried = syncCloses || scenario === "replay closes";
      expect(result.success).toBe(true);
      expect(connect.mock.calls.map(([id]) => id)).toEqual(
        Array(retried ? 3 : 2).fill("conn-worker"),
      );
      expect(sync).toHaveBeenCalledTimes(retried ? 2 : 1);
      expect(transport.close).toHaveBeenCalledTimes(retried ? 2 : 1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(trackError).not.toHaveBeenCalled();
    }
    expect(sync).toHaveBeenCalledWith({ runtime, recover_approvals: false });
    expect(firstLaunch).toHaveBeenCalledTimes(1);
    if (scenario === "empty" || scenario === "replay closes") {
      expect(retryLaunch).toHaveBeenCalledTimes(1);
      expect(retryLaunch.mock.calls[0]?.[0]).toEqual(
        firstLaunch.mock.calls[0]?.[0],
      );
      expect(retryLaunch.mock.calls[0]?.[0].tool_call_id).toBe(toolCallId);
    } else {
      expect(retryLaunch).not.toHaveBeenCalled();
    }
  },
);
