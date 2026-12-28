import { afterEach, describe, expect, mock, test } from "bun:test";
import WebSocket from "ws";
import { STALE_APPROVAL_RECOVERY_DENIAL_REASON } from "@/agent/turn-recovery-policy";
import { turnRuleDirectory } from "@/test-utils/listener-journal";
import { TestDirectory } from "@/test-utils/test-fs";
import {
  getOrCreateProcessTransport,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { cleanupListenerConnection } from "./connection-lifecycle";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { getOutboundQueueStats, OUTBOUND_QUEUE_LIMITS } from "./outbound-wire";
import { startRecoveredApprovalContinuation } from "./recovery";
import { createStoreBoundRecoveryEvidenceWriter } from "./recovery-evidence";
import { acquireRecoveryClaim } from "./recovery-ownership";
import { clearConversationRuntimeState, setActiveRuntime } from "./runtime";
import type { ListenerTransport } from "./transport";
import { consumeTurnRecoveryInput } from "./turn-setup";
import { finishListenerTurn } from "./turn-terminal";
import type { RecoveredApprovalState, StartListenerOptions } from "./types";

class MockSocket {
  bufferedAmount = 0;
  readyState: number = WebSocket.OPEN;
  readonly sent: unknown[] = [];
  onTerminate?: () => void;

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.onTerminate?.();
  }
}

function makeOptions(connectionId: string): StartListenerOptions {
  return {
    connectionId,
    wsUrl: "ws://app-server.test",
    deviceId: connectionId,
    connectionName: connectionId,
    connectionIdCanResume: false,
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

function createTransport(sentPayloads: string[]): ListenerTransport {
  return {
    kind: "local",
    bufferedAmount: 0,
    isOpen: () => true,
    send: (payload: string) => sentPayloads.push(payload),
  };
}

function createRecoveredState(): RecoveredApprovalState {
  const approval = {
    toolCallId: "call-1",
    toolName: "Bash",
    toolArgs: '{"command":"pwd"}',
  };
  return {
    agentId: "agent-1",
    conversationId: "conv-1",
    durableInputIdentities: [{ domain: "input", id: "scheduled-1" }],
    terminalConsumerIds: ["slack:agent-1"],
    autoDecisions: [
      { type: "deny", approval, reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON },
    ],
    allApprovals: [approval],
  };
}

function createApprovedRecoveredState(): RecoveredApprovalState {
  const approval = {
    toolCallId: "call-approved",
    toolName: "Read",
    toolArgs: '{"file_path":"/tmp/example"}',
  };
  return {
    agentId: "agent-1",
    conversationId: "conv-1",
    durableInputIdentities: [{ domain: "input", id: "scheduled-1" }],
    terminalConsumerIds: ["slack:agent-1"],
    autoDecisions: [{ type: "approve", approval }],
    allApprovals: [approval],
  };
}

function createToolResults() {
  return [
    {
      type: "tool" as const,
      tool_call_id: "call-approved",
      status: "success" as const,
      tool_return: "contents",
    },
  ];
}

function createDenialResults() {
  return [
    {
      type: "approval" as const,
      tool_call_id: "call-1",
      approve: false as const,
      reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
    },
  ];
}

function createPreparedToolContext() {
  return {
    toolset: "codex",
    toolsetPreference: "auto",
    preparedToolContext: {
      contextId: "context-1",
      loadedToolNames: [],
      clientTools: [],
      clientSkills: [],
    },
  } as never;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for recovered approval state");
}

afterEach(() => {
  mock.restore();
});

describe("recovered approval lease boundaries", () => {
  test.each(["before terminal send", "during continuation callback"])(
    "claim loss %s fences the stale recovered terminal",
    async (lossPoint) => {
      const listener = createRuntime();
      const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
      runtime.recoveredApprovalState = createRecoveredState();
      const sent: string[] = [];
      let owned = true;
      let attempted: ReturnType<typeof finishListenerTurn> | null = null;
      const processTurn = mock(
        async (
          message,
          socket,
          ownerRuntime,
          _onStatusChange,
          _connectionId,
          batchId,
          turnLease,
          _correlation,
          terminalCommitGuard,
        ) => {
          if (lossPoint === "during continuation callback") {
            await Promise.resolve();
          }
          owned = false;
          if (!turnLease) throw new Error("expected recovery lease");
          attempted = finishListenerTurn(ownerRuntime, turnLease, {
            socket,
            turnId: batchId,
            stopReason: "end_turn",
            agentId: message.agentId,
            conversationId: message.conversationId ?? "default",
            terminalConsumerIds: message.terminalConsumerIds,
            durableInputIdentities: message.durableInputIdentities,
            canCommit: terminalCommitGuard,
          });
        },
      );

      expect(
        await startRecoveredApprovalContinuation(
          runtime,
          createTransport(sent),
          processTurn,
          {
            dependencies: {
              ensureSecretsHydrated: async () => {},
              ensureModAdapters: async () => [],
              prepareToolExecutionContext: async () =>
                createPreparedToolContext(),
              executeApprovalBatch: async () => createDenialResults(),
              recordListenerWork: () => {},
              acquireRecoveryClaim: (async () => ({
                get owned() {
                  return owned;
                },
                complete: async () => false,
                release: async () => {},
                abandon: () => {},
              })) as never,
            },
          },
        ),
      ).toBe(true);
      expect(attempted).toMatchObject({ finished: false });
      expect(
        sent.some(
          (payload) =>
            (JSON.parse(payload) as { type?: string }).type === "turn_finished",
        ),
      ).toBe(false);
      expect(runtime.turnLifecycle.kind).toBe("idle");
    },
  );

  test("timed-out recovery replays terminal pairs to a later App Server owner", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    runtime.recoveredApprovalState = createApprovedRecoveredState();
    runtime.activeConnectionId = "client-a";
    const socketA = new MockSocket();
    const socketB = new MockSocket();
    socketA.bufferedAmount =
      OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES;
    const scope = { agent_id: "agent-1", conversation_id: "conv-1" };
    openListenerConnection({
      runtime: listener,
      connectionId: "client-a",
      writer: socketA as never,
      options: makeOptions("client-a"),
    });
    markListenerConnectionInitialized(listener, "client-a");
    subscribeListenerConnection(listener, "client-a", scope);
    socketA.onTerminate = () => cleanupListenerConnection(listener, "client-a");
    const continuedConnectionIds: Array<string | undefined> = [];
    const continuedMessageConnectionIds: Array<string | undefined> = [];
    const submittedOtids: string[] = [];
    const continuedConsumers: Array<readonly string[] | undefined> = [];
    const continuedIdentities: Array<
      RecoveredApprovalState["durableInputIdentities"]
    > = [];
    const recordedOtids: string[] = [];
    const processTurn = mock(
      async (
        message,
        _socket,
        ownerRuntime,
        _onStatusChange,
        connectionId,
        _batchId,
        turnLease,
      ) => {
        expect(message.processOwnedTurn).not.toBe(true);
        continuedConnectionIds.push(connectionId);
        continuedMessageConnectionIds.push(message.connectionId);
        continuedConsumers.push(message.terminalConsumerIds);
        continuedIdentities.push(message.durableInputIdentities);
        const approvalMessage = message.messages[0] as { otid?: string };
        if (approvalMessage.otid) submittedOtids.push(approvalMessage.otid);
        if (turnLease) ownerRuntime.turnLifecycle.finish(turnLease, "end_turn");
      },
    );
    const handled = startRecoveredApprovalContinuation(
      runtime,
      getOrCreateProcessTransport(listener),
      processTurn,
      {
        connectionId: "client-a",
        dependencies: {
          ensureSecretsHydrated: async () => {},
          ensureModAdapters: async () => [],
          prepareToolExecutionContext: async () => createPreparedToolContext(),
          executeApprovalBatch: async () => createToolResults(),
          recordListenerWork: (_runtime, update) => {
            if (update.requestOtid) recordedOtids.push(update.requestOtid);
          },
        },
      },
    );
    await waitFor(
      () => getOutboundQueueStats(socketA as never).queuedFrames >= 3,
    );
    socketA.terminate();
    await waitFor(() => getOutboundQueueStats(socketA as never).killed);
    openListenerConnection({
      runtime: listener,
      connectionId: "client-b",
      writer: socketB as never,
      options: makeOptions("client-b"),
    });
    markListenerConnectionInitialized(listener, "client-b");
    subscribeListenerConnection(listener, "client-b", scope);

    expect(await handled).toBe(true);
    expect(processTurn).toHaveBeenCalledTimes(1);
    expect(continuedConsumers).toEqual([["slack:agent-1"]]);
    expect(continuedIdentities).toEqual([
      [{ domain: "input", id: "scheduled-1" }],
    ]);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    const terminalTypes = socketB.sent
      .filter(
        (message) => (message as { type?: string }).type === "stream_delta",
      )
      .map(
        (message) =>
          (message as { delta?: { message_type?: string } }).delta
            ?.message_type,
      )
      .filter((messageType) =>
        ["client_tool_end", "tool_return_message"].includes(messageType ?? ""),
      );
    expect(terminalTypes).toEqual(["client_tool_end", "tool_return_message"]);
    expect(runtime.activeConnectionId).toBe("client-b");
    expect(continuedConnectionIds).toEqual(["client-b"]);
    expect(continuedMessageConnectionIds).toEqual(["client-b"]);
    expect(recordedOtids).toHaveLength(1);
    expect(recordedOtids).toEqual(submittedOtids);
  });

  test.each(["transport", "explicit_user"] as const)(
    "recovery claim settlement honors the final interruption cause (%s)",
    async (cause) => {
      const listener = createRuntime();
      listener.connectionId = "conn-owner";
      listener.connectionGeneration = "generation-owner";
      const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
      runtime.recoveredApprovalState = createRecoveredState();
      const directory = new TestDirectory();
      const store = createInterruptedTurnStore(
        turnRuleDirectory(directory.path),
      );
      const actions: string[] = [];
      listener.scheduleRecordedRecovery = () => {
        actions.push("retry");
      };
      const sent: string[] = [];
      try {
        await startRecoveredApprovalContinuation(
          runtime,
          createTransport(sent),
          async (
            _message,
            socket,
            owner,
            _status,
            _connection,
            batch,
            lease,
          ) => {
            if (!lease) throw new Error("missing recovery lease");
            owner.turnLifecycle.markTransportInterruption(lease);
            if (cause === "explicit_user")
              owner.turnLifecycle.requestCancellation({ cause });
            finishListenerTurn(owner, lease, {
              socket,
              turnId: batch,
              stopReason: "cancelled",
              conversationId: owner.conversationId,
              forgetWork: () => {},
              readInterruptedRevision: () =>
                store.read("agent-1", "conv-1")?.revision,
            });
          },
          {
            dependencies: {
              canRecover: async () => true,
              ensureSecretsHydrated: async () => {},
              ensureModAdapters: async () => [],
              prepareToolExecutionContext: async () =>
                createPreparedToolContext(),
              executeApprovalBatch: async () => createDenialResults(),
              recoveryAuthorityStore: store,
              recordListenerWork: createStoreBoundRecoveryEvidenceWriter(
                store,
                () => true,
              ),
              acquireRecoveryClaim: (owner, lost) =>
                acquireRecoveryClaim(owner, lost, {
                  request: async (_, { action }) => {
                    actions.push(action);
                    return {
                      token: "token",
                      fence: 1,
                      expires_at: Date.now() + 15_000,
                      completed: true,
                    };
                  },
                }),
            },
          },
        );
        expect(runtime.turnLifecycle.kind).toBe("idle");
        expect(runtime.recoveredApprovalState).toBeNull();
        expect(actions).toEqual(
          cause === "transport"
            ? ["acquire", "release", "retry"]
            : ["acquire", "complete"],
        );
        expect(
          sent.some((payload) => JSON.parse(payload).type === "turn_finished"),
        ).toBe(cause === "explicit_user");
        const record = store.read("agent-1", "conv-1");
        if (cause === "transport")
          expect(record?.recoveryClaimCompletion?.state).toBe("running");
        else expect(record).toBeNull();
      } finally {
        directory.cleanup();
      }
    },
  );

  test("a dropped direct recovery terminal releases its lease", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    runtime.recoveredApprovalState = createApprovedRecoveredState();
    const transport = {
      kind: "local" as const,
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {
        throw new Error("transport failed");
      },
    } as ListenerTransport;
    const processTurn = mock(async () => {});
    const recordedOtids: string[] = [];

    expect(
      await startRecoveredApprovalContinuation(
        runtime,
        transport,
        processTurn,
        {
          dependencies: {
            ensureSecretsHydrated: async () => {},
            ensureModAdapters: async () => [],
            prepareToolExecutionContext: async () =>
              createPreparedToolContext(),
            executeApprovalBatch: async () => createToolResults(),
            recordListenerWork: (_runtime, update) => {
              if (update.requestOtid) recordedOtids.push(update.requestOtid);
            },
          },
        },
      ),
    ).toBe(true);
    expect(processTurn).not.toHaveBeenCalled();
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(runtime.pendingInterruptedResults).toEqual(createToolResults());
    expect(runtime.pendingInterruptedToolCallIds).toEqual([]);
    expect(runtime.recoveredApprovalState).toBeNull();
    const { messagesToSend } = consumeTurnRecoveryInput(
      runtime,
      "agent-1",
      "conv-1",
    );
    expect(recordedOtids).toHaveLength(1);
    expect(messagesToSend).toEqual([
      expect.objectContaining({
        type: "approval",
        otid: recordedOtids[0],
        approvals: createToolResults(),
      }),
    ]);
  });

  test("recovered denial returns results then drains attributed queued work as a new turn", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    setActiveRuntime(listener);
    runtime.recoveredApprovalState = createRecoveredState();
    enqueueInboundUserMessage(
      runtime,
      {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-1",
        mcpOriginatorSuperRunId: "B",
        mcpOriginatorTokenPresent: true,
        durableInputIdentities: [{ domain: "input", id: "queued-B" }],
        messages: [{ role: "user", content: "message from B" }],
      },
      "B-actor",
    );
    const processed: Array<{
      messages: unknown;
      actor: unknown;
      origin: unknown;
      state: string;
      batch: unknown;
    }> = [];
    try {
      expect(
        await startRecoveredApprovalContinuation(
          runtime,
          createTransport([]),
          async (
            message,
            _socket,
            owner,
            _status,
            _connection,
            batch,
            lease,
          ) => {
            processed.push({
              messages: message.messages,
              actor: message.actingUserId,
              origin: message.mcpOriginatorSuperRunId,
              state: owner.turnLifecycle.kind,
              batch,
            });
            if (processed.length === 1) {
              expect(message.processOwnedTurn).toBe(true);
              expect(owner.queueRuntime.length).toBe(1);
              expect(message.durableInputIdentities).not.toContainEqual({
                domain: "input",
                id: "queued-B",
              });
            } else {
              expect(message.durableInputIdentities).toContainEqual({
                domain: "input",
                id: "queued-B",
              });
            }
            if (lease) owner.turnLifecycle.finish(lease, "end_turn");
          },
          {
            dependencies: {
              ensureSecretsHydrated: async () => {},
              ensureModAdapters: async () => [],
              prepareToolExecutionContext: async () =>
                createPreparedToolContext(),
              executeApprovalBatch: async () => createDenialResults(),
              recordListenerWork: () => {},
            },
          },
        ),
      ).toBe(true);
      await runtime.messageQueue;
      expect(processed).toHaveLength(2);
      expect(JSON.stringify(processed[0]?.messages)).toContain("call-1");
      expect(JSON.stringify(processed[0]?.messages)).not.toContain(
        "message from B",
      );
      expect(processed[0]?.origin).toBeUndefined();
      expect(processed[1]?.origin).toBe("B");
      expect(processed[1]?.actor).toBe("B-actor");
      expect(processed[1]?.state).toBe("idle");
      expect(processed[1]?.batch).not.toBe(processed[0]?.batch);
      expect(runtime.queueRuntime.length).toBe(0);
      expect(runtime.queuedMessagesByItemId.size).toBe(0);
      expect(runtime.recoveredApprovalState).toBeNull();
    } finally {
      setActiveRuntime(null);
    }
  });

  test("stale recovered denial processing emits nothing into a replacement run", async () => {
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      "agent-1",
      "conv-1",
    );
    runtime.recoveredApprovalState = createRecoveredState();
    const sentPayloads: string[] = [];
    let executionStarted = false;
    let resolveExecution!: (
      results: ReturnType<typeof createDenialResults>,
    ) => void;
    const execution = new Promise<ReturnType<typeof createDenialResults>>(
      (resolve) => {
        resolveExecution = resolve;
      },
    );
    const recordedResults: unknown[] = [];
    const processTurn = mock(async () => {});
    const handled = startRecoveredApprovalContinuation(
      runtime,
      createTransport(sentPayloads),
      processTurn,
      {
        dependencies: {
          ensureSecretsHydrated: async () => {},
          ensureModAdapters: async () => [],
          prepareToolExecutionContext: async () => createPreparedToolContext(),
          executeApprovalBatch: async (decisions) => {
            expect(decisions).toEqual(
              createRecoveredState().autoDecisions ?? [],
            );
            executionStarted = true;
            return execution;
          },
          recordListenerWork: (_runtime, update) => {
            if (update.results) recordedResults.push(update.results);
          },
        },
      },
    );
    await waitFor(() => executionStarted);

    clearConversationRuntimeState(runtime);
    const replacementLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    runtime.turnLifecycle.setRunId(replacementLease, "replacement-run");
    sentPayloads.length = 0;
    resolveExecution(createDenialResults());

    expect(await handled).toBe(true);
    expect(processTurn).not.toHaveBeenCalled();
    expect(runtime.turnLifecycle.isCurrent(replacementLease)).toBe(true);
    expect(sentPayloads).toEqual([]);
    expect(recordedResults.at(-1)).toEqual(createDenialResults());
  });
  test("claim expiry during the pre-effect checkpoint skips execution", async () => {
    const listener = createRuntime();
    const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
    runtime.recoveredApprovalState = createApprovedRecoveredState();
    const executeApprovalBatch = mock(async () => createToolResults());
    const scheduleRecordedRecovery = mock(() => {});
    listener.scheduleRecordedRecovery = scheduleRecordedRecovery;
    let expired = false;
    let lost = false;

    expect(
      await startRecoveredApprovalContinuation(
        runtime,
        createTransport([]),
        mock(async () => {}),
        {
          dependencies: {
            ensureSecretsHydrated: async () => {},
            ensureModAdapters: async () => [],
            prepareToolExecutionContext: async () =>
              createPreparedToolContext(),
            executeApprovalBatch,
            recordListenerWork: (_runtime, _update, phase) => {
              if (phase === "before_tool_execution") {
                expired = true;
              }
            },
            acquireRecoveryClaim: (async (
              _runtime: unknown,
              onLost: () => void,
            ) => ({
              get owned() {
                if (expired && !lost) {
                  lost = true;
                  onLost();
                }
                return !expired;
              },
              complete: async () => false,
              release: async () => {},
              abandon: () => {},
            })) as never,
          },
        },
      ),
    ).toBe(true);
    expect(executeApprovalBatch).not.toHaveBeenCalled();
    expect(lost).toBe(true);
    expect(scheduleRecordedRecovery).toHaveBeenCalledTimes(1);
    expect(runtime.turnLifecycle.kind).toBe("idle");
    listener.intentionallyClosed = true;
  });
});
