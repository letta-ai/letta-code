import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createAppServerClient } from "@/app-server-client";
import { ComputerResolutionError } from "@/backend/api/environments";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import { formatExternalCodingAgentId } from "./external-coding-agent";
import {
  REMOTE_EXTERNAL_WORKER_STOPPED,
  sendRemoteExternalCodingAgentMessage,
} from "./remote-external-coding-agent";
import { resolveQualifiedComputer } from "./remote-external-worker-computer";
import { classifyRemoteExternalWorkerControlError } from "./remote-external-worker-control-errors";

const originalBaseUrl = process.env.LETTA_BASE_URL;

afterEach(() => {
  mock.restore();
  if (originalBaseUrl === undefined) delete process.env.LETTA_BASE_URL;
  else process.env.LETTA_BASE_URL = originalBaseUrl;
});

const conversationId = "conv-00000000-0000-4000-8000-000000000001";
const deviceId = `sandbox-agent-parent-${conversationId}-linux-vm`;
const sessionId = "00000000-0000-4000-8000-000000000002";
const sandbox = { deviceId, connectionName: "worker" };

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

const wakeResponses = [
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

  const result = sendRemoteExternalCodingAgentMessage(
    {
      agentId: formatExternalCodingAgentId("claude-code", sessionId, deviceId),
      parentScope: { agentId: "agent-parent", conversationId: "conv-parent" },
      message: "Continue the task",
    },
    { connect },
  );

  if (wake.denied) {
    await expect(result).rejects.toThrow("Cloud computers are disabled.");
    expect(lookups).toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } else if (wake.expires) {
    const error = await result.catch((error: unknown) => error);
    expect(error).toMatchObject({
      message:
        "The worker's cloud sandbox expired and was deleted. Launch a new worker with Agent.",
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
  expect(wakeRequests).toEqual([{ conversationId, resumeOnly: true }]);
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
        resolveComputer: async () => ({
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
        }),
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
