import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Letta } from "@letta-ai/letta-client";
import { WebSocketServer } from "ws";
import { ACTING_USER_ID_HEADER } from "@/agent/acting-user";
import { sendMessageStreamWithBackend } from "@/agent/message";
import { APIBackend } from "@/backend";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { runWithRuntimeContext } from "@/runtime-context";
import { removeTestDirWithLockRetry } from "@/test-utils/test-fs";
import { __clearExecSessionsForTests } from "@/tools/impl/exec-command";
import { backgroundProcesses } from "@/tools/impl/process_manager";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  addToMessageQueue,
  clearPendingMessages,
} from "@/utils/message-queue-bridge";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import {
  createListenerModAdapter,
  disposeListenerModAdapter,
} from "./mod-adapter";
import { getOrCreateConversationPermissionModeStateRef } from "./permission-mode";
import {
  clearProcessServices,
  installProcessEventRouting,
} from "./process-services";
import { consumeQueuedTurn } from "./queue";
import { setActiveRuntime } from "./runtime";
import { LocalListenerTransport } from "./transport";
import { handleApprovalStop } from "./turn-approval";
import { completeSuccessfulListenerTurn } from "./turn-completion";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Notification did not arrive");
    await Bun.sleep(10);
  }
}

const originalActingUserId = process.env.LETTA_ACTING_USER_ID;
let previousBackendMode = resolveBackendMode();
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "notification-steering-"));
  previousBackendMode = resolveBackendMode();
  setConfiguredBackendMode("local");
  delete process.env.LETTA_ACTING_USER_ID;
});

afterEach(async () => {
  setConfiguredBackendMode(previousBackendMode);
  const processes = [...backgroundProcesses.values()];
  for (const process of processes) {
    process.completionNotificationSuppressed = true;
    if (process.status === "running") process.process.kill("SIGKILL");
  }
  await Promise.allSettled(processes.map((process) => process.completion));
  backgroundProcesses.clear();
  __clearExecSessionsForTests();
  clearPendingMessages();
  setActiveRuntime(null);
  if (originalActingUserId === undefined) {
    delete process.env.LETTA_ACTING_USER_ID;
  } else {
    process.env.LETTA_ACTING_USER_ID = originalActingUserId;
  }
  await removeTestDirWithLockRetry(directory);
}, 15_000);

for (const producer of [
  "exec_command",
  "Bash",
  "Monitor",
  "WebSocket",
] as const) {
  for (const [activeUser, owner] of [
    ["user-a", "user-a"],
    ["user-a", "user-b"],
    ["user-a", undefined],
    [undefined, undefined],
  ]) {
    test(`${producer}: ${owner ?? "anonymous"} completion during ${activeUser ?? "anonymous"} turn`, async () => {
      const releaseFile = join(directory, "release");
      const script = join(directory, "wait.cjs");
      writeFileSync(
        script,
        `const fs = require('node:fs'); const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(releaseFile)})) {
            clearInterval(timer); console.log('background complete');
          }
        }, 10);`,
      );
      const listener = createRuntime();
      const scope = { agentId: "agent-1", conversationId: "conv-1" };
      const runtime = getOrCreateScopedRuntime(
        listener,
        scope.agentId,
        scope.conversationId,
      );
      const lease = runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory: directory,
        initialStatus: "PROCESSING_API_RESPONSE",
      });
      const socket = new LocalListenerTransport();
      installProcessEventRouting({
        runtime: listener,
        processTransport: socket,
        opts: {
          connectionId: "conn-1",
          wsUrl: "ws://test",
          deviceId: "device-1",
          connectionName: "test",
          onConnected() {},
          onDisconnected() {},
          onError() {},
        },
        processQueuedTurn: async () => {
          throw new Error("Must not start an idle turn");
        },
      });
      const tool = producer === "WebSocket" ? "Monitor" : producer;
      const prepared = await prepareToolExecutionContextForSpecificTools(
        [tool],
        {
          workingDirectory: directory,
          runtimeContext: { ...scope, actingUserId: owner },
        },
      );
      const requests: Array<{ actor: string | null; body: unknown }> = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          requests.push({
            actor: request.headers.get(ACTING_USER_ID_HEADER),
            body: await request.json(),
          });
          return new Response(
            'data: {"message_type":"stop_reason","stop_reason":"end_turn"}\n\n',
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          );
        },
      });
      const backend = new APIBackend({
        getClient: async () =>
          new Letta({
            apiKey: "test-key",
            baseURL: server.url.toString(),
            maxRetries: 0,
          }),
      });
      const wsServer =
        producer === "WebSocket" ? new WebSocketServer({ port: 0 }) : undefined;
      try {
        const command = `"${process.execPath}" "${script}"`;
        const address = wsServer?.address();
        const source =
          producer === "WebSocket" && address && typeof address !== "string"
            ? { ws: { url: `ws://127.0.0.1:${address.port}` } }
            : { command };
        const result = await runWithRuntimeContext(
          { actingUserId: "unrelated-user" },
          () =>
            executeTool(
              tool,
              producer === "exec_command"
                ? {
                    cmd: command,
                    description: "Background check",
                    yield_time_ms: 250,
                  }
                : producer === "Bash"
                  ? {
                      command,
                      description: "Background check",
                      run_in_background: true,
                    }
                  : {
                      ...source,
                      description: "Background check",
                      persistent: true,
                    },
              { toolContextId: prepared.contextId },
            ),
        );
        expect(result.status).toBe("success");
        await runWithRuntimeContext({ actingUserId: activeUser }, async () => {
          if (wsServer) {
            await waitFor(() => wsServer.clients.size > 0);
            for (const client of wsServer.clients)
              client.send("background complete");
          } else writeFileSync(releaseFile, "go");
          await waitFor(
            () =>
              runtime.queueRuntime.length === (producer === "Monitor" ? 2 : 1),
          );
        });
        enqueueInboundUserMessage(
          runtime,
          {
            type: "message",
            ...scope,
            messages: [{ role: "user", content: "Change direction now" }],
          },
          activeUser,
        );
        const approval = {
          toolCallId: "call-next",
          toolName: "Bash",
          toolArgs: '{"command":"pwd"}',
        };
        const continuation = await handleApprovalStop({
          approvals: [approval],
          runtime,
          socket,
          ...scope,
          turnWorkingDirectory: directory,
          turnPermissionModeState:
            getOrCreateConversationPermissionModeStateRef(
              listener,
              scope.agentId,
              scope.conversationId,
            ),
          dequeuedBatchId: "batch-1",
          msgRunIds: [],
          turnInput: { messages: [] },
          pendingNormalizationInterruptedToolCallIds: [],
          turnToolContextId: prepared.contextId,
          turnLease: lease,
          processOwnedTurn: true,
          buildSendOptions: () => ({
            ...scope,
            actingUserId: activeUser,
            streamTokens: true,
            background: true,
          }),
          dependencies: {
            classifyApprovals: async () => ({
              autoAllowed: [
                {
                  approval,
                  parsedArgs: {},
                  context: null,
                  permission: { decision: "allow" },
                },
              ],
              autoDenied: [],
              needsUserInput: [],
            }),
            executeApprovalBatch: async () => [
              {
                type: "tool",
                tool_call_id: approval.toolCallId,
                status: "success",
                tool_return: directory,
              },
            ],
            ensureSecretsHydrated: async () => {},
            sendApprovalContinuation: async (
              conversationId,
              messages,
              options,
            ) => {
              const stream = await sendMessageStreamWithBackend(
                backend,
                conversationId,
                messages,
                { ...options, preparedToolContext: prepared, skillSources: [] },
              );
              for await (const _event of stream) {
              }
              return {
                kind: "terminal",
                drainResult: { stopReason: "end_turn", apiDurationMs: 0 },
              };
            },
          },
        });
        expect(continuation.kind).toBe("terminal");
        expect(runtime.turnLifecycle.kind).toBe("active");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.actor).toBe(activeUser ?? null);
        const body = JSON.stringify(
          (requests[0]?.body as { messages: unknown[] }).messages,
        );
        expect(body).toContain("call-next");
        expect(body).toContain("background complete");
        expect(body).toContain("Change direction now");
        expect(body).toContain('"attribution":{}');
        expect(runtime.queueRuntime.length).toBe(0);
      } finally {
        clearProcessServices(listener);
        releaseToolExecutionContext(prepared.contextId);
        server.stop(true);
        for (const client of wsServer?.clients ?? []) client.terminate();
        wsServer?.close();
      }
    }, 15_000);
  }
}

test("an idle monitor notification starts its turn as the launch user", async () => {
  const script = join(directory, "complete.cjs");
  writeFileSync(script, "console.log('monitor complete');");
  const listener = createRuntime();
  setActiveRuntime(listener);
  const scope = { agentId: "agent-monitor", conversationId: "conv-monitor" };
  const receivedActingUserIds: Array<string | undefined> = [];
  installProcessEventRouting({
    runtime: listener,
    processTransport: new LocalListenerTransport(),
    opts: {
      connectionId: "conn-monitor",
      wsUrl: "ws://test",
      deviceId: "device-monitor",
      connectionName: "test",
      onConnected() {},
      onDisconnected() {},
      onError() {},
    },
    processQueuedTurn: async (incoming) => {
      receivedActingUserIds.push(incoming.actingUserId);
    },
  });
  const prepared = await prepareToolExecutionContextForSpecificTools(
    ["Monitor"],
    {
      workingDirectory: directory,
      runtimeContext: { ...scope, actingUserId: "user-launcher" },
    },
  );

  try {
    const result = await runWithRuntimeContext(
      { actingUserId: "user-other" },
      () =>
        executeTool(
          "Monitor",
          {
            command: `"${process.execPath}" "${script}"`,
            description: "Monitor acting user",
            timeout_ms: 5_000,
          },
          { toolContextId: prepared.contextId },
        ),
    );
    expect(result.status).toBe("success");
    await waitFor(() => receivedActingUserIds.length > 0);
    expect(receivedActingUserIds.every((id) => id === "user-launcher")).toBe(
      true,
    );
  } finally {
    clearProcessServices(listener);
    releaseToolExecutionContext(prepared.contextId);
  }
}, 15_000);

for (const event of ["task_notification", "mod_continue"] as const) {
  test(`a full listener queue keeps accepted messages and delivers ${event} once`, async () => {
    const listener = createRuntime();
    setActiveRuntime(listener);
    const scope = { agentId: "agent-1", conversationId: "conv-1" };
    const runtime = getOrCreateScopedRuntime(
      listener,
      scope.agentId,
      scope.conversationId,
    );
    const socket = new LocalListenerTransport();
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: directory,
    });
    const enqueue = (content: string) =>
      enqueueInboundUserMessage(runtime, {
        type: "message",
        ...scope,
        messages: [{ role: "user", content }],
      });
    const accepted = Array.from({ length: 100 }, (_, i) => String(i));
    expect(accepted.every(enqueue)).toBe(true);
    expect(runtime.queueRuntime.isFull).toBe(true);

    try {
      if (event === "task_notification") {
        installProcessEventRouting({
          runtime: listener,
          processTransport: socket,
          opts: {
            connectionId: "conn-1",
            wsUrl: "ws://test",
            deviceId: "device-1",
            connectionName: "test",
            onConnected() {},
            onDisconnected() {},
            onError() {},
          },
          processQueuedTurn: async () => {},
        });
        addToMessageQueue({ ...scope, kind: event, text: "finished" });
        await runtime.messageQueue;
      } else {
        writeFileSync(
          join(directory, "continue.ts"),
          `export function activate(letta) {
            letta.events.on("turn_end", () => ({ continue: "finished" }));
          }`,
        );
        listener.memfsSyncedAgents.set(scope.agentId, Promise.resolve(false));
        listener.modAdapter = createListenerModAdapter({
          globalModsDirectory: directory,
          cacheDirectory: join(directory, "cache"),
          registerCapabilitiesGlobally: false,
        });
        await listener.modAdapter.reload();
        await completeSuccessfulListenerTurn({
          runtime,
          socket,
          ...scope,
          workingDirectory: directory,
          permissionMode: "strict",
          transcriptLines: [],
          getCachedAgent: () => null,
          isInterrupted: () => !runtime.turnLifecycle.isCurrent(lease),
        });
      }
      expect(enqueue("retry")).toBe(false);
      runtime.turnLifecycle.finish(lease, "end_turn");
      const turn = consumeQueuedTurn(runtime)?.queuedTurn;
      expect(turn?.messages).toEqual(
        [...accepted, "finished"].map((content) =>
          expect.objectContaining({ role: "user", content }),
        ),
      );
      expect(consumeQueuedTurn(runtime)).toBeNull();
      expect(enqueue("retry")).toBe(true);
    } finally {
      disposeListenerModAdapter(listener);
      clearProcessServices(listener);
    }
  });
}
