import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Letta } from "@letta-ai/letta-client";
import { ACTING_USER_ID_HEADER } from "@/agent/acting-user";
import {
  getConversationId,
  getCurrentAgentId,
  setConversationId,
  setCurrentAgentId,
} from "@/agent/context";
import { sendMessageStreamWithBackend } from "@/agent/message";
import { APIBackend } from "@/backend";
import {
  prepareToolExecutionContextForSpecificTools,
  releaseToolExecutionContext,
} from "@/tools/manager";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
  suspendListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import {
  createInterruptedTurnStore,
  type InterruptedTurnRecord,
  recordedToolResults,
} from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { finalizeHandledRecoveryTurn } from "./recovery";
import { clearConversationRuntimeState } from "./runtime";
import { finishDrainedTeleport, handleTeleportRequest } from "./teleport";
import type { ListenerTransport } from "./transport";
import { handleApprovalStop } from "./turn-approval";
import { releaseListenerTurnContext } from "./turn-context";
import type { TurnLease } from "./turn-lifecycle";
import { finishListenerTurn } from "./turn-terminal";

function createOpenTransport(sentPayloads: string[] = []): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sentPayloads.push(payload),
  };
}

function openTestConnection(
  listener: ReturnType<typeof createRuntime>,
  connectionId: string,
): void {
  openListenerConnection({
    runtime: listener,
    connectionId,
    writer: createOpenTransport(),
    options: {
      connectionId,
      wsUrl: "ws://test",
      deviceId: "device-test",
      connectionName: "Test",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    },
  });
}

async function waitForPendingApproval(
  runtime: ReturnType<typeof getOrCreateScopedRuntime>,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (runtime.pendingApprovalResolvers.size > 0) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error("Approval request was not registered");
}

function beginApprovalTestTurn(
  runtime: ReturnType<typeof getOrCreateScopedRuntime>,
) {
  return runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
    initialStatus: "PROCESSING_API_RESPONSE",
  });
}

function startToolApproval(
  runtime: ReturnType<typeof getOrCreateScopedRuntime>,
  turnLease: TurnLease,
  overrides: Partial<Parameters<typeof handleApprovalStop>[0]> = {},
) {
  return handleApprovalStop({
    approvals: [
      {
        toolCallId: "call-1",
        toolName: "Write",
        toolArgs: JSON.stringify({
          file_path: "/tmp/listener-approval-test.txt",
          content: "requires permission",
        }),
      },
    ],
    runtime,
    socket: createOpenTransport(),
    agentId: "agent-1",
    conversationId: "conv-1",
    turnWorkingDirectory: process.cwd(),
    turnPermissionModeState: { mode: "strict" },
    dequeuedBatchId: "batch-1",
    msgRunIds: [],
    turnInput: { messages: [] },
    pendingNormalizationInterruptedToolCallIds: [],
    turnToolContextId: null,
    turnLease,
    buildSendOptions: () =>
      ({
        agentId: "agent-1",
        streamTokens: true,
        background: true,
        workingDirectory: process.cwd(),
      }) as never,
    ...overrides,
  });
}

describe("listener turn lifecycle integration", () => {
  afterEach(() => {
    setCurrentAgentId(null);
    setConversationId(null);
  });

  test("lost recovery authority suppresses a pending classification result", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const turnLease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
      initialStatus: "PROCESSING_API_RESPONSE",
    });
    const sentPayloads: string[] = [];
    let authoritative = true;
    let resolveClassification!: (value: {
      autoAllowed: never[];
      autoDenied: never[];
      needsUserInput: never[];
    }) => void;
    const classification = new Promise<{
      autoAllowed: never[];
      autoDenied: never[];
      needsUserInput: never[];
    }>((resolve) => {
      resolveClassification = resolve;
    });

    const result = startToolApproval(runtime, turnLease, {
      socket: createOpenTransport(sentPayloads),
      authorityGuard: () => authoritative,
      dependencies: {
        classifyApprovals: (() => classification) as never,
      },
    });
    authoritative = false;
    resolveClassification({
      autoAllowed: [],
      autoDenied: [],
      needsUserInput: [],
    });

    expect((await result).kind).toBe("interrupted");
    expect(sentPayloads).toEqual([]);
  });

  test("publishes classification outcome before waiting for user approval", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const turnLease = beginApprovalTestTurn(runtime);
    runtime.turnLifecycle.setRunId(turnLease, "run-1");
    const sentPayloads: string[] = [];

    const approvalResultPromise = startToolApproval(runtime, turnLease, {
      socket: createOpenTransport(sentPayloads),
      runId: "run-1",
    });
    await waitForPendingApproval(runtime);

    const classificationEvents = sentPayloads
      .map((payload) => JSON.parse(payload) as Record<string, unknown>)
      .filter(
        (message) =>
          message.type === "stream_delta" &&
          (message.delta as Record<string, unknown> | undefined)
            ?.message_type === "approval_classification_end",
      );
    expect(classificationEvents).toEqual([
      expect.objectContaining({
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
        delta: expect.objectContaining({
          run_id: "run-1",
          auto_allowed_tool_call_ids: [],
          auto_denied_tool_call_ids: [],
          user_input_tool_call_ids: ["call-1"],
          permission_mode: "strict",
        }),
      }),
    ]);

    clearConversationRuntimeState(runtime);
    expect((await approvalResultPromise).kind).toBe("interrupted");
  });

  test("disconnect cleanup during a live approval cannot leave stale processing ownership", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const turnLease = beginApprovalTestTurn(runtime);

    const approvalResultPromise = startToolApproval(runtime, turnLease);

    await waitForPendingApproval(runtime);
    clearConversationRuntimeState(runtime);

    const approvalResult = await approvalResultPromise;
    expect(approvalResult.kind).toBe("interrupted");
    expect(turnLease.signal.aborted).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(runtime.isProcessing).toBe(false);
    expect(runtime.cancelRequested).toBe(false);
    expect(runtime.loopStatus).toBe("WAITING_ON_INPUT");
    expect(runtime.activeRunId).toBeNull();
    expect(runtime.turnLifecycle.currentLease).toBeNull();
    expect(runtime.pendingApprovalResolvers.size).toBe(0);
  });

  test("an old approval unwind cannot mutate a replacement turn", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const staleLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "PROCESSING_API_RESPONSE",
    });
    const approvalResultPromise = startToolApproval(runtime, staleLease);

    await waitForPendingApproval(runtime);
    clearConversationRuntimeState(runtime);
    const replacementLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });

    expect((await approvalResultPromise).kind).toBe("interrupted");
    expect(runtime.turnLifecycle.isCurrent(replacementLease)).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("active");
    expect(runtime.isProcessing).toBe(true);
  });

  test("an explicitly process-owned tool executes without a remote listener connection", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const turnLease = beginApprovalTestTurn(runtime);
    const approval = {
      toolCallId: "call-process",
      toolName: "Bash",
      toolArgs: '{"command":"pwd"}',
    };
    const executeApprovalBatch = mock(async () => [
      {
        type: "tool" as const,
        tool_call_id: approval.toolCallId,
        status: "success" as const,
        tool_return: "/workspace",
      },
    ]);
    const waitForApprovalTransportOpen = mock(async () => {
      throw new Error("process transport should not wait for a remote client");
    });

    const result = await startToolApproval(runtime, turnLease, {
      approvals: [approval],
      socket: {
        kind: "runtime",
        bufferedAmount: 0,
        isOpen: () => false,
        send: () => {
          throw new Error("process transport cannot send implicitly");
        },
      },
      processOwnedTurn: true,
      dependencies: {
        classifyApprovals: async () => ({
          autoAllowed: [
            { approval, parsedArgs: { command: "pwd" }, context: null },
          ],
          autoDenied: [],
          needsUserInput: [],
        }),
        executeApprovalBatch,
        ensureSecretsHydrated: async () => {},
        sendApprovalContinuation: async () => ({
          kind: "terminal" as const,
          drainResult: { stopReason: "end_turn" as const, apiDurationMs: 0 },
        }),
        waitForApprovalTransportOpen,
      } as never,
    });

    expect(result.kind).toBe("terminal");
    expect(waitForApprovalTransportOpen).toHaveBeenCalledTimes(0);
    expect(executeApprovalBatch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["user-a", "user-b"],
    [undefined, "user-b"],
    ["user-a", undefined],
    ["user-a", "user-a"],
    [undefined, undefined],
  ])(
    "active actor %s yields request attribution to queued author %s",
    async (activeUser, queuedUser) => {
      const runtime = getOrCreateScopedRuntime(
        createRuntime(),
        "agent-1",
        "conv-1",
      );
      const turnLease = runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
        initialStatus: "PROCESSING_API_RESPONSE",
      });
      enqueueInboundUserMessage(runtime, {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        messages: [
          {
            role: "user",
            content: "scheduled reminder",
            otid: "reminder-otid",
            attribution: {},
          },
        ],
      });
      enqueueInboundUserMessage(
        runtime,
        {
          type: "message",
          agentId: "agent-1",
          conversationId: "conv-1",
          messages: [{ role: "user", content: "queued input" }],
        },
        queuedUser,
      );
      const approval = {
        toolCallId: "call-monitor",
        toolName: "Bash",
        toolArgs: '{"command":"pwd"}',
      };
      const requests: Array<{ actor: string | undefined; body: unknown }> = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const actor = request.headers.get(ACTING_USER_ID_HEADER) ?? undefined;
          requests.push({ actor, body: await request.json() });
          if (actor !== queuedUser) {
            return Response.json(
              { message: "Conversation not found" },
              { status: 404 },
            );
          }
          return new Response(
            'data: {"message_type":"stop_reason","stop_reason":"end_turn"}\n\n',
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          );
        },
      });
      const client = new Letta({
        apiKey: "test-key",
        baseURL: server.url.toString(),
        maxRetries: 0,
      });
      const backend = new APIBackend({ getClient: async () => client });
      const preparedToolContext =
        await prepareToolExecutionContextForSpecificTools([]);

      try {
        const result = await startToolApproval(runtime, turnLease, {
          approvals: [approval],
          processOwnedTurn: true,
          buildSendOptions: () =>
            ({
              agentId: "agent-1",
              streamTokens: true,
              background: true,
              workingDirectory: process.cwd(),
              actingUserId: activeUser,
            }) as never,
          dependencies: {
            classifyApprovals: async () => ({
              autoAllowed: [{ approval, parsedArgs: {}, context: null }],
              autoDenied: [],
              needsUserInput: [],
            }),
            executeApprovalBatch: async () => [
              {
                type: "tool" as const,
                tool_call_id: approval.toolCallId,
                status: "success" as const,
                tool_return: "/workspace",
              },
            ],
            ensureSecretsHydrated: async () => {},
            sendApprovalContinuation: async (
              conversationId: string,
              messages: Parameters<typeof sendMessageStreamWithBackend>[2],
              options: Parameters<typeof sendMessageStreamWithBackend>[3],
            ) => {
              const stream = await sendMessageStreamWithBackend(
                backend,
                conversationId,
                messages,
                {
                  ...options,
                  preparedToolContext,
                  skillSources: [],
                },
              );
              for await (const _event of stream) {
              }
              return {
                kind: "terminal" as const,
                drainResult: {
                  stopReason: "end_turn" as const,
                  apiDurationMs: 0,
                },
              };
            },
          } as never,
        });

        expect(result.kind).toBe("terminal");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.actor).toBe(queuedUser);
        expect(JSON.stringify(requests[0]?.body)).toContain("call-monitor");
        expect(JSON.stringify(requests[0]?.body)).toContain(
          "scheduled reminder",
        );
        expect(JSON.stringify(requests[0]?.body)).toContain('"attribution":{}');
        expect(JSON.stringify(requests[0]?.body)).toContain("reminder-otid");
        expect(JSON.stringify(requests[0]?.body)).toContain("queued input");
        if (queuedUser) {
          expect(JSON.stringify(requests[0]?.body)).toContain(
            JSON.stringify({ acting_user_id: queuedUser }),
          );
        }
        expect(runtime.queueRuntime.length).toBe(0);
        runtime.turnLifecycle.finish(turnLease, "end_turn");
      } finally {
        server.stop(true);
        releaseToolExecutionContext(preparedToolContext.contextId);
      }
    },
  );

  test("teleport yields after persisting the current tool result", async () => {
    const listener = createRuntime();
    const agentId = "agent-turn-teleport-fixture";
    const conversationId = "conv-turn-teleport-fixture";
    const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
      initialStatus: "EXECUTING_CLIENT_SIDE_TOOL",
    });
    openTestConnection(listener, "cloud-relay");
    handleTeleportRequest({
      listener,
      connectionId: "cloud-relay",
      command: {
        type: "teleport_request",
        request_id: "teleport-1",
        teleport_id: "teleport-1",
        runtime: { agent_id: agentId, conversation_id: conversationId },
        target: {
          connection_id: "target-connection",
          device_id: "target-device",
          connection_name: "Cloud",
        },
      },
    });
    const approval = {
      toolCallId: "call-teleport",
      toolName: "Bash",
      toolArgs: '{"command":"letta teleport cloud"}',
    };
    const sendApprovalContinuation = mock(async () => {
      throw new Error("source must not start another model step");
    });

    const result = await startToolApproval(runtime, turnLease, {
      agentId,
      conversationId,
      approvals: [approval],
      processOwnedTurn: true,
      dependencies: {
        classifyApprovals: async () => ({
          autoAllowed: [{ approval, parsedArgs: {}, context: null }],
          autoDenied: [],
          needsUserInput: [],
        }),
        executeApprovalBatch: async () => [
          {
            type: "tool" as const,
            tool_call_id: approval.toolCallId,
            status: "success" as const,
            tool_return: '{"status":"waiting_for_source"}',
          },
        ],
        ensureSecretsHydrated: async () => {},
        sendApprovalContinuation,
      } as never,
    });

    expect(result.kind).toBe("teleport");
    if (result.kind === "teleport") {
      expect(result.pendingTeleport.activeTurn).toBe(true);
      expect(result.pendingTeleport.continuation?.approvals).toEqual([
        {
          type: "tool",
          tool_call_id: "call-teleport",
          status: "success",
          tool_return: '{"status":"waiting_for_source"}',
        },
      ]);
    }
    expect(sendApprovalContinuation).toHaveBeenCalledTimes(0);
  });

  test("a text-only turn becomes ready at its end-turn boundary", () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    openTestConnection(listener, "cloud-relay");
    handleTeleportRequest({
      listener,
      connectionId: "cloud-relay",
      command: {
        type: "teleport_request",
        request_id: "teleport-text",
        teleport_id: "teleport-text",
        runtime: { agent_id: "agent-1", conversation_id: "conv-1" },
        target: {
          connection_id: "target-connection",
          device_id: "target-device",
          connection_name: "Cloud",
        },
      },
    });

    finishDrainedTeleport(runtime, () =>
      runtime.turnLifecycle.finish(lease, "end_turn"),
    );

    const pending = [...(listener.pendingTeleports?.values() ?? [])].find(
      (teleport) => teleport.teleportId === "teleport-text",
    );
    expect(pending?.readyAt).toEqual(expect.any(Number));
  });

  test("checkpoints exact tool outcomes before waiting for replacement transport", async () => {
    const directory = mkdtempSync(join(tmpdir(), "approval-checkpoint-"));
    try {
      const store = createInterruptedTurnStore(directory);
      const runtime = getOrCreateScopedRuntime(
        createRuntime(),
        "agent-1",
        "conv-1",
      );
      const turnLease = runtime.turnLifecycle.begin({
        origin: "message",
        workingDirectory: process.cwd(),
        initialStatus: "PROCESSING_API_RESPONSE",
      });
      runtime.turnLifecycle.setRunId(turnLease, "run-checkpoint");
      const approval = {
        toolCallId: "call-checkpoint",
        toolName: "Bash",
        toolArgs: '{"command":"pwd"}',
      };
      const exactResults = [
        {
          type: "tool" as const,
          tool_call_id: approval.toolCallId,
          status: "success" as const,
          tool_return: "/workspace/exact",
        },
      ];
      let transportOpen = true;
      let durableRecord: InterruptedTurnRecord = {
        agentId: "agent-1",
        conversationId: "conv-1",
        runId: "run-checkpoint",
        toolCallIds: [],
        results: [],
        requestOtid: "initial-otid",
        workingDirectory: process.cwd(),
      };
      let enterTransportWait!: () => void;
      const transportWaitEntered = new Promise<void>((resolve) => {
        enterTransportWait = resolve;
      });
      let releaseTransportWait!: (result: "interrupted") => void;
      const transportWait = new Promise<"interrupted">((resolve) => {
        releaseTransportWait = resolve;
      });

      const approvalPromise = startToolApproval(runtime, turnLease, {
        approvals: [approval],
        socket: {
          kind: "runtime",
          bufferedAmount: 0,
          isOpen: () => transportOpen,
          send: () => {},
        },
        dependencies: {
          classifyApprovals: async () => ({
            autoAllowed: [
              { approval, parsedArgs: { command: "pwd" }, context: null },
            ],
            autoDenied: [],
            needsUserInput: [],
          }),
          executeApprovalBatch: async () => {
            transportOpen = false;
            return exactResults;
          },
          ensureSecretsHydrated: async () => {},
          recordListenerWork: (
            _runtime: typeof runtime,
            update: Partial<InterruptedTurnRecord>,
          ) => {
            durableRecord = { ...durableRecord, ...update };
            store.write(durableRecord);
          },
          waitForApprovalTransportOpen: async () => {
            enterTransportWait();
            return transportWait;
          },
        } as never,
      });

      await transportWaitEntered;
      const recovered = createInterruptedTurnStore(directory).read(
        "agent-1",
        "conv-1",
      );
      expect(recovered?.results).toEqual(exactResults);
      expect(
        recovered && recordedToolResults(recovered, [approval.toolCallId]),
      ).toEqual(exactResults);

      runtime.turnLifecycle.requestCancellation({ cause: "transport" });
      releaseTransportWait("interrupted");
      expect((await approvalPromise).kind).toBe("interrupted");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a relay-owned turn waits for reconnect before execution and terminal emission", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const turnLease = beginApprovalTestTurn(runtime);
    const approval = {
      toolCallId: "call-relay",
      toolName: "Bash",
      toolArgs: '{"command":"pwd"}',
    };
    let transportOpen = false;
    const executeApprovalBatch = mock(async () => {
      transportOpen = false;
      return [
        {
          type: "tool" as const,
          tool_call_id: approval.toolCallId,
          status: "success" as const,
          tool_return: "/workspace",
        },
      ];
    });
    const executionStartedAtWait: boolean[] = [];
    const waitForApprovalTransportOpen = mock(async () => {
      executionStartedAtWait.push(executeApprovalBatch.mock.calls.length > 0);
      transportOpen = true;
      return "open" as const;
    });

    const result = await startToolApproval(runtime, turnLease, {
      approvals: [approval],
      socket: {
        kind: "runtime",
        bufferedAmount: 0,
        isOpen: () => transportOpen,
        send: () => {},
      },
      dependencies: {
        classifyApprovals: async () => ({
          autoAllowed: [
            { approval, parsedArgs: { command: "pwd" }, context: null },
          ],
          autoDenied: [],
          needsUserInput: [],
        }),
        executeApprovalBatch,
        ensureSecretsHydrated: async () => {},
        sendApprovalContinuation: async () => ({
          kind: "terminal" as const,
          drainResult: { stopReason: "end_turn" as const, apiDurationMs: 0 },
        }),
        waitForApprovalTransportOpen,
      } as never,
    });

    expect(result.kind).toBe("terminal");
    expect(waitForApprovalTransportOpen).toHaveBeenCalledTimes(2);
    expect(executionStartedAtWait).toEqual([false, true]);
    expect(executeApprovalBatch).toHaveBeenCalledTimes(1);
  });

  test("approval proceeds when a scoped subscriber reconnects with a new ID", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const connect = (id: string) => {
      openTestConnection(listener, id);
      markListenerConnectionInitialized(listener, id);
      subscribeListenerConnection(listener, id, {
        agent_id: "agent-1",
        conversation_id: "conv-1",
      });
    };
    connect("conn-original");
    runtime.activeConnectionId = "conn-original";
    const turnLease = beginApprovalTestTurn(runtime);
    const executeApprovalBatch = mock(async () => [
      {
        type: "tool" as const,
        tool_call_id: "call-1",
        status: "success" as const,
        tool_return: "contents",
      },
    ]);
    const result = await startToolApproval(runtime, turnLease, {
      originConnectionId: "conn-original",
      dependencies: {
        classifyApprovals: async ([approval]: Parameters<
          typeof handleApprovalStop
        >[0]["approvals"]) => {
          suspendListenerConnection(listener, "conn-original");
          connect("conn-reconnected");
          return {
            autoAllowed: [{ approval, parsedArgs: {}, context: null }],
            autoDenied: [],
            needsUserInput: [],
          };
        },
        executeApprovalBatch,
        ensureSecretsHydrated: async () => {},
        waitForApprovalTransportOpen: async () => "interrupted" as const,
        sendApprovalContinuation: async () => ({
          kind: "terminal" as const,
          drainResult: { stopReason: "end_turn" as const, apiDurationMs: 0 },
        }),
      } as never,
    });
    expect(result.kind).toBe("terminal");
    expect(executeApprovalBatch).toHaveBeenCalledTimes(1);
  });

  test("a stale tool execution cannot emit results under a replacement run", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const staleLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(staleLease, "stale-run");
    const sentPayloads: string[] = [];
    let executionStarted = false;
    let resolveExecution!: (results: never[]) => void;
    const execution = new Promise<never[]>((resolve) => {
      resolveExecution = resolve;
    });
    const executeApprovalBatch = mock(
      async (
        _decisions: unknown,
        _unused: unknown,
        options?: {
          onStreamingOutput?: (id: string, chunk: string) => void;
          onFileWrite?: (path: string, content: string) => void;
        },
      ) => {
        executionStarted = true;
        const results = await execution;
        options?.onStreamingOutput?.("call-1", "late output");
        options?.onFileWrite?.("late.txt", "late content");
        return results;
      },
    );
    const approval = {
      toolCallId: "call-1",
      toolName: "Bash",
      toolArgs: '{"command":"pwd"}',
    };
    const owner = startToolApproval(runtime, staleLease, {
      approvals: [approval],
      socket: createOpenTransport(sentPayloads),
      dependencies: {
        classifyApprovals: (async () => ({
          autoAllowed: [
            { approval, parsedArgs: { command: "pwd" }, context: null },
          ],
          autoDenied: [],
          needsUserInput: [],
        })) as never,
        executeApprovalBatch: executeApprovalBatch as never,
        ensureSecretsHydrated: async () => {},
      },
    });
    for (let attempt = 0; attempt < 100 && !executionStarted; attempt += 1) {
      await Bun.sleep(1);
    }
    expect(executionStarted).toBe(true);

    clearConversationRuntimeState(runtime);
    const replacementLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(replacementLease, "replacement-run");
    sentPayloads.length = 0;
    resolveExecution([
      {
        type: "tool",
        tool_call_id: "call-1",
        status: "success",
        tool_return: "ok",
      },
    ] as never[]);

    expect((await owner).kind).toBe("interrupted");
    expect(runtime.turnLifecycle.isCurrent(replacementLease)).toBe(true);
    expect(sentPayloads).toEqual([]);
  });

  test("recovery errors finish with safe detail before loop diagnostics", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    const lease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(lease, "run-recovery-error");
    const sentPayloads: string[] = [];

    const transition = finalizeHandledRecoveryTurn(
      runtime,
      createOpenTransport(sentPayloads),
      {
        drainResult: { stopReason: "error" } as never,
        agentId: "agent-1",
        conversationId: "conv-1",
        turnId: "test-turn-1",
      },
      (options) => finishListenerTurn(runtime, lease, options),
    );
    const payloads = sentPayloads.map((payload) => JSON.parse(payload));

    expect(transition.finished).toBe(true);
    expect(payloads.map(({ type }) => type)).toEqual([
      "turn_finished",
      "stream_delta",
    ]);
    expect(payloads[0]).toMatchObject({
      type: "turn_finished",
      stop_reason: "error",
      error: "The request failed. Please try again.",
    });
    expect(JSON.stringify(payloads[0])).not.toContain(
      "Recovery continuation ended unexpectedly",
    );
    expect(payloads[1]).toMatchObject({
      delta: { run_id: "run-recovery-error" },
    });
  });

  test("a stale recovery owner cannot finish or report errors for its replacement", () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    const staleLease = runtime.turnLifecycle.begin({
      origin: "approval_recovery",
      workingDirectory: process.cwd(),
    });

    clearConversationRuntimeState(runtime);
    const replacementLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    const sentPayloads: string[] = [];

    const transition = finalizeHandledRecoveryTurn(
      runtime,
      createOpenTransport(sentPayloads),
      {
        drainResult: { stopReason: "error" } as never,
        agentId: "agent-1",
        conversationId: "conv-1",
        turnId: "test-turn-1",
      },
      (options) => finishListenerTurn(runtime, staleLease, options),
    );

    expect(transition.finished).toBe(false);
    expect(runtime.turnLifecycle.isCurrent(replacementLease)).toBe(true);
    expect(runtime.turnLifecycle.kind).toBe("active");
    expect(sentPayloads).toEqual([]);
  });

  test("an externally reset owner releases its process context", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    setCurrentAgentId("agent-1");
    setConversationId("conv-1");

    clearConversationRuntimeState(runtime);

    expect(() => getCurrentAgentId()).toThrow("No agent context set");
    expect(getConversationId()).toBeNull();
  });

  test("a stale owner cannot release a replacement turn's process context", () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    clearConversationRuntimeState(runtime);
    runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    setCurrentAgentId("agent-1");
    setConversationId("conv-1");

    releaseListenerTurnContext({
      runtime,
      agentId: "agent-1",
      conversationId: "conv-1",
    });

    expect(getCurrentAgentId()).toBe("agent-1");
    expect(getConversationId()).toBe("conv-1");
  });
});
