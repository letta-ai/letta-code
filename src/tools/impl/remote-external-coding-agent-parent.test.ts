import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { AppServerClient } from "@/app-server-client";
import { LETTA_CLOUD_API_URL } from "@/auth/oauth";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import { launchRemoteExternalCodingAgent } from "./remote-external-coding-agent";
import {
  formatOutdatedComputerError,
  formatRemoteStartupError,
} from "./remote-external-startup-errors";
import { launchSubagent } from "./task";

const originalApiKey = process.env.LETTA_API_KEY;
const originalBaseUrl = process.env.LETTA_BASE_URL;

afterEach(() => {
  mock.restore();
  if (originalApiKey === undefined) delete process.env.LETTA_API_KEY;
  else process.env.LETTA_API_KEY = originalApiKey;
  if (originalBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
  else process.env.LETTA_BASE_URL = originalBaseUrl;
});

test("rejects cloud OpenCode before contacting the provisioning API", async () => {
  await settingsManager.initialize();
  process.env.LETTA_API_KEY = "test-key";
  process.env.LETTA_BASE_URL = "https://api.example.test";
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected provisioning request"),
  );
  const trackError = spyOn(telemetry, "trackError").mockImplementation(
    () => {},
  );
  spyOn(telemetry, "flush").mockResolvedValue(undefined);
  const connect = mock(async () => {
    throw new Error("Unexpected worker connection");
  });
  const result = await launchRemoteExternalCodingAgent(
    {
      type: "opencode",
      computer: "cloud",
      prompt: "Fix the bug",
      description: "Fix the bug",
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
    },
    {
      connect,
      spawn: () => {
        throw new Error("Unexpected follow task");
      },
    },
  );

  expect(fetch).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(trackError).not.toHaveBeenCalled();
  expect(result.success).toBe(false);
  for (const harness of ["claude-code", "codex", "cursor", "antigravity"]) {
    expect(result).toHaveProperty("error", expect.stringContaining(harness));
  }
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
    sandboxError: {
      errorCode: "agents-limit-exceeded",
      message: "Agent limit reached.",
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
  { status: 200, offlineFirst: false },
  { status: 200, offlineFirst: true },
  { status: 404, offlineFirst: false },
])(
  "cloud launch retry looks up the same sandbox by device ID (%j)",
  async ({ status, offlineFirst }) => {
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
    const launchError =
      offlineFirst || status === 404
        ? "App-server socket closed"
        : "Launch socket closed";
    let offline = offlineFirst;
    const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
      input,
    ) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/v1/environments/sandbox-worker") {
        if (offline) {
          offline = false;
          return Response.json({ ...environment, connectionId: null });
        }
        return status === 200
          ? Response.json({ ...environment, connectionId: "conn-new" })
          : Response.json({ detail: "Sandbox not found" }, { status });
      }
      return Response.json({ connections: [], hasNextPage: false });
    }) as typeof globalThis.fetch);
    const launchSubagent = mock(
      async (
        _command: Parameters<AppServerClient["launchSubagent"]>[0],
        _options?: Parameters<AppServerClient["launchSubagent"]>[1],
      ) => ({
        success: true,
        task_id: "remote-task",
        output_file: "/remote/output",
      }),
    ).mockRejectedValueOnce(new Error(launchError));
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
        reconnectDelayMs: 0,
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
      expect(first?.[1]).toBeUndefined();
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
        error: `Couldn't launch codex on cloud: ${launchError}`,
      });
      expect(launchSubagent).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(1);
    }
    expect(fetch).toHaveBeenCalledTimes(offlineFirst ? 2 : 1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://api.example.test/v1/environments/sandbox-worker",
    );
  },
);

test.each([
  { version: "0.34.59", supported: false },
  { version: "0.34.70", supported: false },
  { version: undefined, supported: false },
  { version: "0.34.71", supported: true },
  { version: "0.34.71", nodeVersion: "v20.19.0", supported: false },
  { version: "0.34.71", nodeVersion: "21.7.3", supported: false },
  { version: "0.34.71", nodeVersion: "v22.0.0", supported: true },
])(
  "remote Antigravity listener compatibility (%j)",
  async ({ version, supported, nodeVersion }) => {
    const trackError = spyOn(telemetry, "trackError").mockImplementation(
      () => {},
    );
    spyOn(telemetry, "flush").mockResolvedValue(undefined);
    const launchSubagent = mock(
      async (_command: Parameters<AppServerClient["launchSubagent"]>[0]) => ({
        success: true,
        task_id: "remote-task",
        output_file: "/remote/output",
      }),
    );
    const client = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
      launchSubagent,
    } as unknown as AppServerClient;
    const connect = mock(async () => client);
    const result = await launchRemoteExternalCodingAgent(
      {
        type: "antigravity",
        computer: "worker",
        prompt: "Fix the bug",
        description: "Fix the bug",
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
            lastHeartbeat: Date.now(),
            lastSeenAt: 1,
            firstSeenAt: 1,
            metadata: {
              launch_subagent_notify_caller: true,
              nodeVersion,
              ...(version === undefined ? {} : { lettaCodeVersion: version }),
            },
          },
        }),
        connect,
        spawn: () => ({
          taskId: "local-task",
          outputFile: "/local/output",
          subagentId: "local-subagent",
        }),
      },
    );

    if (supported) {
      expect(result.success).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(launchSubagent).toHaveBeenCalledTimes(1);
      expect(launchSubagent.mock.calls[0]?.[0].args.harness).toBe(
        "antigravity",
      );
      expect(trackError).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({
        success: false,
        error: nodeVersion
          ? expect.any(String)
          : formatOutdatedComputerError("antigravity", "worker"),
      });
      expect(connect).not.toHaveBeenCalled();
      expect(trackError.mock.calls[0]?.[2]).toEqual(
        expect.stringContaining('"stage":"outdated_computer"'),
      );
    }
  },
);

test.each([
  "claude-code",
  "codex",
  "opencode",
  "cursor",
  "antigravity",
] as const)(
  "forwards repository readiness to %s on a connected worker",
  async (type) => {
    const launchSubagent = mock(
      async (
        _command: Parameters<AppServerClient["launchSubagent"]>[0],
        _options?: Parameters<AppServerClient["launchSubagent"]>[1],
      ) => ({
        success: true,
        task_id: "remote-task",
        output_file: "/remote/output",
      }),
    );
    const client = {
      onMessage: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
      launchSubagent,
    } as unknown as AppServerClient;
    const result = await launchRemoteExternalCodingAgent(
      {
        type,
        computer: "worker",
        prompt: "Review the project",
        description: "Review the project",
        parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
        cloudOptions: {
          githubRepositories: [{ owner: "example", repo: "project" }],
        },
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
            lastHeartbeat: Date.now(),
            lastSeenAt: 1,
            firstSeenAt: 1,
            metadata: {
              launch_subagent_notify_caller: true,
              lettaCodeVersion: "0.34.84",
            },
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
    expect(launchSubagent.mock.calls[0]).toMatchObject([
      { args: { cloud_skill_repositories: ["project"] } },
      { timeoutMs: 330_000 },
    ]);
  },
);

test("Codex cloud selectors share the cloud sign-in guidance", () => {
  const cloud = formatRemoteStartupError("codex", "cloud", "not_signed_in");
  for (const selector of ["cloud-sandbox", "Cloud"]) {
    expect(formatRemoteStartupError("codex", selector, "not_signed_in")).toBe(
      cloud,
    );
  }
  expect(formatRemoteStartupError("codex", "laptop", "not_signed_in")).not.toBe(
    cloud,
  );
});

test("a named offline handoff records a failed launch against the resolved device", async () => {
  await settingsManager.initialize();
  process.env.LETTA_BASE_URL = LETTA_CLOUD_API_URL;
  process.env.LETTA_API_KEY = "test-key";
  spyOn(telemetry, "trackError").mockImplementation(() => {});
  spyOn(telemetry, "flush").mockResolvedValue(undefined);
  const records: unknown[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        url: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/environments")
          return Response.json({
            connections: [
              {
                id: "env-a",
                connectionName: "workstation",
                deviceId: "device-a",
                status: "offline",
                connectionId: null,
              },
            ],
            hasNextPage: false,
          });
        if (path === "/v1/subagents" && init?.method === "POST")
          records.push(JSON.parse(String(init.body)));
        return Response.json({}, { status: 400 });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const result = await launchSubagent(
    {
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      harness: "claude-code",
      computer: "workstation",
      prompt: "Inspect the project",
      description: "Inspect",
      fork_context: false,
    },
    undefined,
    { handoff: true },
  );
  expect(result).toMatchObject({
    success: false,
    error: expect.stringContaining("offline"),
  });
  expect(records).toEqual([
    expect.objectContaining({
      parent_conversation_id: "conv-parent",
      status: "failed",
      error_code: "computer_offline",
      device_id: "device-a",
      computer: "workstation",
    }),
  ]);
});
