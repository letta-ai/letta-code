import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createAppServerClient } from "@/app-server-client";
import { ComputerResolutionError } from "@/backend/api/environments";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import { caller } from "@/test-utils/send-agent-message-fixture";
import { formatExternalCodingAgentId } from "./external-coding-agent";
import {
  REMOTE_EXTERNAL_WORKER_STOPPED,
  sendRemoteExternalCodingAgentMessage,
  stopRemoteExternalCodingAgent,
} from "./remote-external-coding-agent";
import { resolveQualifiedComputer } from "./remote-external-worker-computer";
import { classifyRemoteExternalWorkerControlError } from "./remote-external-worker-control-errors";
import { REMOTE_FOLLOW_UP_OFFLINE_BACKOFFS_MS } from "./remote-follow-up-retry";
import { send_agent_message } from "./send-agent-message";

const originalBaseUrl = process.env.LETTA_BASE_URL;

afterEach(() => {
  jest.useRealTimers();
  mock.restore();
  if (originalBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
  else process.env.LETTA_BASE_URL = originalBaseUrl;
});

const conversationId = "conv-00000000-0000-4000-8000-000000000001";
const deviceId = `sandbox-agent-parent-${conversationId}-linux-vm`;
const sessionId = "00000000-0000-4000-8000-000000000002";
const sandbox = { deviceId, connectionName: "worker" };

const resolvedComputer = {
  connectionId: "connection",
  environment: {
    ...sandbox,
    id: "environment",
    connectionId: "connection",
    organizationId: "org",
    podId: "pod",
    connectedAt: 1,
    lastHeartbeat: 1,
    lastSeenAt: 1,
    firstSeenAt: 1,
    metadata: { subagent_message: true, worker_persists_status: true },
  },
};

const pausedComputerMessage =
  'Computer "device-test" is paused. Choose Connect from its menu bar menu to reconnect.';

test("a qualified paused computer reports how to reconnect", async () => {
  await settingsManager.initialize();
  spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({
      deviceId: "device-test",
      connectionId: null,
      lastHeartbeat: null,
      status: "paused",
    }),
  );

  await expect(
    resolveQualifiedComputer("device-test", { agentId: "agent-parent" }),
  ).rejects.toMatchObject({
    constructor: ComputerResolutionError,
    code: "computer_paused",
    message: pausedComputerMessage,
  });
});

test.each([
  [
    "a resolution error",
    new ComputerResolutionError("computer_paused", pausedComputerMessage),
  ],
  ["a plain error", new Error(pausedComputerMessage)],
])("classifies a paused computer reported as %s", (_kind, error) => {
  expect(classifyRemoteExternalWorkerControlError(error)).toBe(
    "computer_paused",
  );
});

test("stopping an expired sandbox never requests a replacement", async () => {
  await settingsManager.initialize();
  const wakeRequests: unknown[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(input.toString(), init);
    if (request.method === "GET")
      return Response.json({ ...sandbox, connectionId: null });
    wakeRequests.push(await request.json());
    return Response.json({}, { status: 410 });
  }) as typeof globalThis.fetch);

  const result = await stopRemoteExternalCodingAgent({
    agentId: formatExternalCodingAgentId("claude-code", sessionId, deviceId),
    parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
  });
  expect(wakeRequests).toEqual([{ conversationId, resumeOnly: true }]);
  expect(result).toEqual({ stopped: false });
});

const wakeResponses = [
  {
    status: 201,
    body: { ...sandbox, resumed: false, restored: true },
    lookupStatus: 404,
    expires: false,
    harness: "codex" as const,
  },
  { status: 410, body: {}, lookupStatus: 200, expires: true },
  {
    status: 409,
    body: { code: "SANDBOX_EXPIRED" },
    lookupStatus: 404,
    expires: true,
  },
  {
    status: 403,
    body: {
      errorCode: "CLOUD_SANDBOX_DISABLED",
      message: "Cloud computers are disabled.",
    },
    lookupStatus: 200,
    expires: false,
    denied: true,
  },
  {
    status: 403,
    body: {
      errorCode: "SANDBOX_CREDITS_EXHAUSTED",
      message: "Cloud requires credits.",
    },
    lookupStatus: 200,
    expires: false,
    denied: true,
  },
  {
    status: 200,
    body: { ...sandbox, resumed: false },
    lookupStatus: 200,
    expires: true,
  },
  {
    status: 201,
    body: { ...sandbox, resumed: false },
    lookupStatus: 200,
    expires: true,
  },
  {
    status: 200,
    body: { ...sandbox, resumed: true },
    lookupStatus: 200,
    expires: false,
  },
];

test.each(wakeResponses)("cloud worker follow-up wake (%j)", async (wake) => {
  await settingsManager.initialize();
  process.env.LETTA_BASE_URL = "https://api.example.test";
  const trackError = spyOn(telemetry, "trackError").mockImplementation(
    () => {},
  );
  spyOn(telemetry, "flush").mockResolvedValue(undefined);
  const wakeRequests: unknown[] = [];
  let lookups = 0;
  const fetch = (async (input, init) => {
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(input.toString(), init);
    const path = new URL(request.url).pathname;
    if (
      path === "/v1/agents/agent-parent/sandboxes" &&
      request.method === "POST"
    ) {
      wakeRequests.push(await request.json());
      return Response.json(wake.body, { status: wake.status });
    }
    if (path === `/v1/environments/${deviceId}` && request.method === "GET") {
      lookups++;
      if (lookups === 1 && wake.lookupStatus === 404)
        return Response.json({}, { status: 404 });
      return Response.json({
        ...sandbox,
        connectionId: lookups === 1 ? null : "conn-worker",
        lastHeartbeat: Date.now(),
        metadata: { subagent_message: true },
      });
    }
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  }) as typeof globalThis.fetch;
  spyOn(globalThis, "fetch").mockImplementation(fetch);
  const client = createAppServerClient({
    url: "ws://worker.example.test",
    WebSocket: class {
      readyState = 1;
      on() {}
      send() {}
      close() {}
    },
  });
  const send = spyOn(client, "sendSubagentMessage").mockImplementation(
    async ({ request_id }) => ({
      type: "subagent_message_response",
      request_id: request_id ?? "test-request",
      success: true,
      delivery: "steered",
    }),
  );
  const connect = mock(async (_connectionId: string) => client);

  const harness = wake.harness ?? "claude-code";
  const result = sendRemoteExternalCodingAgentMessage(
    {
      agentId: formatExternalCodingAgentId(harness, sessionId, deviceId),
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      message: "Continue the task",
    },
    { connect },
  );

  if (wake.denied) {
    await expect(result).rejects.toMatchObject({ message: wake.body.message });
    expect(lookups).toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } else if (wake.expires) {
    const error = await result.catch((error: unknown) => error);
    expect(error).toMatchObject({
      message:
        "The worker's cloud sandbox expired and was deleted. Launch a new worker with Handoff.",
    });
    expect(classifyRemoteExternalWorkerControlError(error)).toBe(
      "sandbox_expired",
    );
    expect(lookups).toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } else {
    expect(await result).toEqual({ delivery: "steered" });
    expect(connect).toHaveBeenCalledWith("conn-worker", {
      agentId: "agent-parent",
      conversationId: "conv-parent",
    });
    expect(send).toHaveBeenCalledTimes(1);
  }
  expect(wakeRequests).toEqual([
    {
      conversationId,
      resumeOnly: true,
      restoreWorker: {
        source: harness === "codex" ? "codex" : "claude_code",
        sessionId,
      },
    },
  ]);
  expect(trackError).not.toHaveBeenCalled();
});

test.each([
  ["claude-code", "caller abort"],
  ["codex", "confirmed TaskStop"],
] as const)(
  "resumes %s through the public Status WebSocket and releases it on %s",
  async (harness, source) => {
    const controller = new AbortController();
    const closed = Promise.withResolvers<void>();
    const completion = Promise.withResolvers<unknown>();
    let interrupt: ((reason?: unknown) => Promise<void>) | undefined;
    const connect = async () =>
      createAppServerClient({
        url: "ws://worker.example.test",
        WebSocket: class extends EventEmitter {
          readyState = 1;
          constructor(_url: string) {
            super();
          }
          send(data: string) {
            const command = JSON.parse(data);
            if (command.type !== "subagent_message") return;
            if (
              command.persist_status !== undefined ||
              command.worker_session_id !== undefined ||
              command.notify_parent_on_completion !== undefined
            ) {
              this.close(1008);
              return;
            }
            this.emit(
              "message",
              JSON.stringify({
                type: "subagent_message_response",
                request_id: command.request_id,
                success: true,
                delivery: "resumed",
              }),
            );
          }
          close(code = 1000) {
            this.readyState = 3;
            this.emit("close", { code });
            closed.resolve();
          }
        },
      });
    const result = await sendRemoteExternalCodingAgentMessage(
      {
        agentId: formatExternalCodingAgentId(harness, sessionId, deviceId),
        parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
        message: "Continue the task",
        signal: controller.signal,
      },
      {
        resolveComputer: async () => resolvedComputer,
        connect,
        track: (args) => {
          interrupt = args.interrupt;
          void args.completion.then(completion.resolve, completion.resolve);
          return { taskId: "task", outputFile: "/output", subagentId: "local" };
        },
      },
    );
    expect(result.delivery).toBe("resumed");
    if (source === "caller abort") {
      const reason = new Error("Follow cancelled");
      controller.abort(reason);
      expect(await completion.promise).toBe(reason);
    } else {
      if (!interrupt) throw new Error("The resumed task was not tracked");
      await interrupt(REMOTE_EXTERNAL_WORKER_STOPPED);
      expect(await completion.promise).toEqual(
        new Error("Stopped following the remote worker"),
      );
    }
    await closed.promise;
  },
);

function followUpAcrossDisconnect(
  lookup: (attempt: number) => void,
  { signal, drops = 1 }: { signal?: AbortSignal; drops?: number } = {},
) {
  const trackError = spyOn(telemetry, "trackError").mockImplementation(
    () => {},
  );
  spyOn(telemetry, "flush").mockResolvedValue(undefined);
  const requests: string[] = [];
  let lookups = 0;
  class DroppingSocket extends EventEmitter {
    readyState = 1;
    constructor(_url: string) {
      super();
    }
    send(data: string) {
      const command = JSON.parse(data);
      if (command.type !== "subagent_message") return;
      requests.push(command.request_id);
      if (requests.length <= drops) return this.close();
      this.emit(
        "message",
        JSON.stringify({
          type: "subagent_message_response",
          request_id: command.request_id,
          success: true,
          delivery: "steered",
        }),
      );
    }
    close() {
      this.readyState = 3;
      this.emit("close", { code: 1006 });
    }
  }
  const result = runWithRuntimeContext(caller, () =>
    send_agent_message(
      {
        agent_id: `codex_${sessionId}@device-test`,
        message: "Continue",
        signal,
      },
      {
        sendRemoteExternalMessage: (params) =>
          sendRemoteExternalCodingAgentMessage(params, {
            reconnectDelayMs: signal ? 60_000 : 0,
            resolveComputer: async () => {
              lookup(lookups++);
              return {
                ...resolvedComputer,
                environment: {
                  ...resolvedComputer.environment,
                  deviceId: "device-test",
                },
              };
            },
            connect: async () =>
              createAppServerClient({
                url: "ws://worker.example.test",
                WebSocket: DroppingSocket,
              }),
          }),
      },
    ),
  ).then(({ content }) => JSON.parse(content));
  return { result, requests, lookups: () => lookups, trackError };
}

const offline = new Error('Computer "device-test" is offline');

test("a follow-up reuses the request when the last offline retry succeeds", async () => {
  const { result, requests } = followUpAcrossDisconnect((attempt) => {
    if (attempt === 1)
      throw new ComputerResolutionError("computer_offline", "Disconnected");
    if (attempt > 1 && attempt < 5) throw offline;
  });
  expect(await result).toMatchObject({
    status: "accepted",
    delivery: "remote/steer",
  });
  expect(REMOTE_FOLLOW_UP_OFFLINE_BACKOFFS_MS).toEqual([
    1_000, 2_000, 4_000, 8_000,
  ]);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
});

test.each([
  [offline, 6],
  [new ComputerResolutionError("computer_paused", pausedComputerMessage), 2],
] as const)(
  "a failed reconnect leaves acceptance unknown (%s)",
  async (error, count) => {
    const { result, requests, lookups } = followUpAcrossDisconnect(
      (attempt) => {
        if (attempt > 0) throw error;
      },
    );
    expect(await result).toMatchObject({
      status: "acceptance_unknown",
      error: error.message,
    });
    expect(lookups()).toBe(count);
    expect(requests).toHaveLength(1);
  },
);

test("a second socket close leaves acceptance unknown without another resend", async () => {
  const { result, requests } = followUpAcrossDisconnect(() => {}, { drops: 2 });
  expect(await result).toMatchObject({ status: "acceptance_unknown" });
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
});

test("offline before the first send is a definite submission failure", async () => {
  const { result, requests, lookups, trackError } = followUpAcrossDisconnect(
    () => {
      throw offline;
    },
  );
  expect(await result).toMatchObject({ status: "submission_failed" });
  expect(trackError.mock.calls[0]?.[0]).toBe("external_worker_launch_failed");
  expect(lookups()).toBe(1);
  expect(requests).toHaveLength(0);
});

test("aborting offline backoff stops the follow-up before another lookup", async () => {
  const controller = new AbortController();
  const { result, requests, lookups, trackError } = followUpAcrossDisconnect(
    (attempt) => {
      if (attempt === 0) return;
      setImmediate(() => controller.abort(new Error("Cancelled")));
      throw offline;
    },
    { signal: controller.signal },
  );
  expect(await result).toMatchObject({ error: "Cancelled" });
  expect(trackError).not.toHaveBeenCalled();
  expect(lookups()).toBe(2);
  expect(requests).toHaveLength(1);
});

test("a cloud steer can wait through the full repository clone deadline", async () => {
  jest.useFakeTimers();
  const result = await sendRemoteExternalCodingAgentMessage(
    {
      agentId: formatExternalCodingAgentId("claude-code", sessionId, deviceId),
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      message: "Continue",
    },
    {
      resolveComputer: async () => resolvedComputer,
      connect: async () =>
        createAppServerClient({
          url: "ws://worker.example.test",
          WebSocket: class extends EventEmitter {
            readyState = 1;
            constructor(_url: string) {
              super();
            }
            send(data: string) {
              const command = JSON.parse(data);
              if (command.type !== "subagent_message") return;
              jest.advanceTimersByTime(300_001);
              this.emit(
                "message",
                JSON.stringify({
                  type: "subagent_message_response",
                  request_id: command.request_id,
                  success: true,
                  delivery: "steered",
                }),
              );
            }
            close() {
              this.readyState = 3;
            }
          },
        }),
    },
  );
  expect(result).toEqual({ delivery: "steered" });
});
