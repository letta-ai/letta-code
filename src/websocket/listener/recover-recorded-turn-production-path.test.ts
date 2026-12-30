import { expect, mock, spyOn, test } from "bun:test";
import { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import WebSocket from "ws";
import { __testSetBackend } from "@/backend";
import * as agentApi from "@/backend/api/agents";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { settingsManager } from "@/settings-manager";
import { settleTurnOutput } from "@/test-utils/listener-journal";
import { TestDirectory } from "@/test-utils/test-fs";
import { handleRuntimeStartCommand } from "./commands/runtime-start";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import {
  commitAdmittedInput,
  commitInputDisposition,
  ordinaryInputIdentity,
  reserveInputDisposition,
} from "./input-disposition";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { runDetachedListenerTask } from "./listener-task";
import { prepareCommittedQueuedTurn } from "./queue";
import { recoverRecordedTurns } from "./recover-recorded-turn";
import { acquireRecoveryClaim } from "./recovery-ownership";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { createRestoredQueuePumpWake } from "./restored-queue-pump";
import { evictConversationRuntimeIfIdle, setActiveRuntime } from "./runtime";
import { createRecoveryScheduler } from "./scoped-recovery.test-helpers";
import { safeSocketSend } from "./socket-send";
import { drainJournalExecutors } from "./state/journal-executors";
import { JournalInputLedger } from "./state/journal-input-ledger";
import { bindTurnJournal } from "./state/journal-turn-store";
import { ListenerStateStore } from "./state/listener-state-store";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "./state/turn-directories";
import { replaySyncStateForRuntime } from "./sync-replay";
import { handleIncomingMessage } from "./turn";
import { createTurnFinishedStore } from "./turn-finished-replay";
import type { IncomingMessage, StartListenerOptions } from "./types";
import { __listenerWarmupTestUtils } from "./warmup";

class OpenSocket {
  readonly bufferedAmount = 0;
  readonly readyState = WebSocket.OPEN;
  readonly sent: unknown[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
}

function connectionOptions(): StartListenerOptions {
  return {
    connectionId: "conn-owner",
    wsUrl: "ws://listener.test",
    deviceId: "device-owner",
    connectionName: "Owner",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
}

async function eventually(
  assertion: () => void,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(2);
    }
  }
}

async function settleTurns(
  turns: Set<Promise<unknown>>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (turns.size > 0) {
    const pending = [...turns];
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new Error(`${pending.length} recovered turn(s) never settled`);
    await Promise.race([Promise.allSettled(pending), Bun.sleep(remaining)]);
    for (const turn of pending) turns.delete(turn);
  }
}

async function setupRecovery(stopReason?: "requires_approval" | "end_turn") {
  const directory = new TestDirectory();
  const originalHome = process.env.HOME;
  const agentId = "agent-production-recovery";
  const conversationId = "default";
  process.env.HOME = directory.path;
  await settingsManager.reset();
  await settingsManager.initialize();

  const backend = new FakeHeadlessBackend(agentId, undefined, {
    storageDir: directory.createDir("backend"),
  });
  const streamSpy = spyOn(backend, "createConversationMessageStream");
  const retrieveAgentSpy = spyOn(backend, "retrieveAgent");
  const recoveryBackend = {
    retrieveAgent: backend.retrieveAgent.bind(backend),
    retrieveRun: async (runId: string) => ({
      id: runId,
      status: stopReason ? "completed" : "running",
      stop_reason: stopReason,
    }),
  } as never;
  __testSetBackend(backend);
  __listenerWarmupTestUtils.setWarmupDepsForTests({
    ensureMemfsSyncedForAgent: async () => false,
    ensureSecretsHydratedForAgent: async () => {},
  });

  const recoveredTurns = new Set<Promise<unknown>>();
  const processTurn = ((...args: Parameters<typeof handleIncomingMessage>) => {
    const turn = handleIncomingMessage(...args);
    recoveredTurns.add(turn);
    return turn;
  }) as typeof handleIncomingMessage;

  const listener = createRuntime();
  listener.connectionId = "conn-replacement";
  listener.connectionGeneration = "generation-replacement";
  const socket = new OpenSocket();
  openListenerConnection({
    runtime: listener,
    connectionId: "conn-owner",
    writer: socket as never,
    options: connectionOptions(),
  });
  markListenerConnectionInitialized(listener, "conn-owner");
  setActiveRuntime(listener);

  async function cleanup() {
    listener.intentionallyClosed = true;
    setActiveRuntime(null);
    try {
      await settleTurns(recoveredTurns);
    } finally {
      __listenerWarmupTestUtils.resetWarmupDepsForTests();
      __testSetBackend(null);
      await settingsManager.reset();
      process.env.HOME = originalHome;
      directory.cleanup();
    }
  }

  return {
    directory,
    agentId,
    conversationId,
    listener,
    socket,
    streamSpy,
    retrieveAgentSpy,
    recoveryBackend,
    processTurn,
    cleanup,
  };
}

test("real recovered turns retire an ACKed predecessor before processing its independent successor", async () => {
  const {
    directory,
    agentId,
    conversationId,
    listener,
    streamSpy,
    retrieveAgentSpy,
    recoveryBackend,
    processTurn,
    cleanup,
  } = await setupRecovery();
  subscribeListenerConnection(listener, "conn-owner", {
    agent_id: agentId,
    conversation_id: conversationId,
  });
  try {
    const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
    runtime.skillSources = [];
    const predecessorIdentity = ordinaryInputIdentity("input-predecessor");
    const successorIdentity = ordinaryInputIdentity("input-successor");
    if (!predecessorIdentity || !successorIdentity)
      throw new Error("missing deterministic input identities");
    for (const identity of [predecessorIdentity, successorIdentity]) {
      const admission = reserveInputDisposition(runtime, identity);
      if (admission.kind !== "reserved")
        throw new Error(`failed to reserve ${identity.id}`);
      expect(
        commitInputDisposition(runtime, admission.reservation, "started", {
          incoming: {
            type: "message",
            messages: [
              { role: "user", content: identity.id, otid: identity.id },
            ],
          },
        }),
      ).toBe(true);
    }

    const store = createInterruptedTurnStore();
    const terminalStore = createTurnFinishedStore();
    const lineageId = "lineage-predecessor";
    const predecessor = store.write({
      agentId,
      conversationId,
      runId: "run-predecessor",
      toolCallIds: ["call-predecessor"],
      results: [
        {
          tool_call_id: "call-predecessor",
          status: "success",
          tool_return: "predecessor-result",
        },
      ],
      requestOtid: "request-predecessor",
      workingDirectory: directory.path,
      durableInputIdentities: [predecessorIdentity],
      recoveryClaimCompletion: {
        lineageId,
        state: "running",
        effectToolCallIds: ["call-predecessor"],
      },
    });
    const successor = store.write(
      {
        ...predecessor,
        runId: "run-successor",
        toolCallIds: ["call-successor"],
        results: [
          {
            tool_call_id: "call-successor",
            status: "success",
            tool_return: "successor-result",
          },
        ],
        requestOtid: "request-successor",
        durableInputIdentities: [successorIdentity],
        recoveryClaimCompletion: {
          lineageId,
          state: "running",
          independentSuccessor: true,
          effectRevision: predecessor.revision,
          effectRunId: predecessor.runId,
          effectToolCallIds: predecessor.toolCallIds,
          effectRequestOtid: predecessor.requestOtid,
          effectWorkingDirectory: predecessor.workingDirectory,
          effectResults: predecessor.results,
          effectInputIdentities: predecessor.durableInputIdentities,
        },
      },
      predecessor.revision,
    );
    const predecessorSnapshot = store.readRecoverySnapshot(
      agentId,
      conversationId,
      lineageId,
    );
    if (!predecessorSnapshot)
      throw new Error("missing predecessor recovery authority");

    const order: string[] = [];
    const terminalOwners: unknown[] = [];
    const authorityTokens: string[] = [];
    let claimNumber = 0;
    const acquireClaim = mock(async () => {
      const number = ++claimNumber;
      let owned = true;
      return {
        get owned() {
          return owned;
        },
        complete: async () => {
          order.push(`claim-${number}-complete`);
          const completionSnapshot = store.readRecoverySnapshot(
            agentId,
            conversationId,
            number === 1
              ? lineageId
              : (store.read(agentId, conversationId)?.recoveryClaimCompletion
                  ?.lineageId ?? "missing-successor-lineage"),
          );
          if (completionSnapshot)
            authorityTokens.push(completionSnapshot.revisionToken);
          terminalOwners.push(
            terminalStore.read(agentId, conversationId)?.terminals.at(-1)
              ?.owner,
          );
          if (number === 1) {
            expect(store.read(agentId, conversationId)).toMatchObject({
              revision: successor.revision,
              runId: "run-successor",
              toolCallIds: ["call-successor"],
            });
          }
          owned = false;
          return true;
        },
        release: async () => {
          owned = false;
        },
        abandon: () => {
          owned = false;
        },
      } as never;
    });
    const resume = mock(async () => {
      const current = store.read(agentId, conversationId);
      const recoveringPredecessor =
        current?.recoveryClaimCompletion?.independentSuccessor === true;
      return {
        pendingApprovals: [
          {
            toolCallId: recoveringPredecessor
              ? "call-predecessor"
              : "call-successor",
            toolName: "Bash",
            toolArgs: "{}",
          },
        ],
      };
    });

    await recoverRecordedTurns(listener, {
      store,
      terminalStore,
      backend: recoveryBackend,
      resume: resume as never,
      canRecover: async () => true,
      acquireClaim: acquireClaim as never,
      processTurn,
      setCwd: () => {},
      retryDelayMs: 1,
    });

    await eventually(() => {
      expect(streamSpy).toHaveBeenCalledTimes(2);
      expect(acquireClaim).toHaveBeenCalledTimes(2);
      expect(order).toEqual(["claim-1-complete", "claim-2-complete"]);
      expect(store.read(agentId, conversationId)).toBeNull();
    });
    expect(terminalOwners[0]).toMatchObject({
      interruptedRevision: predecessor.revision,
      recoveryLineageId: lineageId,
    });
    const predecessorTerminalAuthority = (
      terminalOwners[0] as { interruptedAuthorityRevision?: string }
    ).interruptedAuthorityRevision;
    expect(predecessorTerminalAuthority).toBeDefined();
    expect(predecessorTerminalAuthority).not.toBe(
      predecessorSnapshot.revisionToken,
    );
    expect(predecessorTerminalAuthority).not.toBe(authorityTokens[0]);
    const successorOwner = terminalOwners[1] as {
      interruptedRevision?: string;
      interruptedAuthorityRevision?: string;
      recoveryLineageId?: string;
    };
    expect(successorOwner.interruptedRevision).toBeDefined();
    expect(successorOwner.interruptedRevision).toBe(
      successorOwner.interruptedAuthorityRevision,
    );
    expect(successorOwner.interruptedRevision).not.toBe(successor.revision);
    expect(successorOwner.recoveryLineageId).toBeDefined();
    expect(
      streamSpy.mock.calls.map((call) =>
        JSON.stringify(call[1]).includes("call-predecessor")
          ? "predecessor"
          : "successor",
      ),
    ).toEqual(["predecessor", "successor"]);

    await recoverRecordedTurns(listener, {
      store,
      terminalStore,
      backend: recoveryBackend,
      resume: resume as never,
      canRecover: async () => true,
      acquireClaim: acquireClaim as never,
      processTurn,
      retryDelayMs: 1,
    });
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(acquireClaim).toHaveBeenCalledTimes(2);
    expect(retrieveAgentSpy).toHaveBeenCalled();
  } finally {
    await cleanup();
  }
}, 15_000);

test.each(["absent", "disconnected"] as const)(
  "recorded recovery preserves the next tool result when the subscriber is %s",
  async (subscriber) => {
    const {
      directory,
      agentId,
      conversationId,
      listener,
      socket,
      streamSpy,
      recoveryBackend,
      processTurn,
      cleanup,
    } = await setupRecovery();
    const path = directory.createFile("example.txt", "recovered contents");
    try {
      settingsManager.setToolsetPreference(agentId, "default");
      const runtime = getOrCreateScopedRuntime(
        listener,
        agentId,
        conversationId,
      );
      runtime.skillSources = [];
      const store = createInterruptedTurnStore();
      const pendingApproval = {
        toolCallId: "call-first",
        toolName: "Read",
        toolArgs: "{}",
      };
      store.write({
        agentId,
        conversationId,
        runId: "run-first",
        toolCallIds: [pendingApproval.toolCallId],
        results: [
          {
            tool_call_id: pendingApproval.toolCallId,
            status: "success",
            tool_return: "first result",
          },
        ],
        requestOtid: "request-first",
        workingDirectory: directory.path,
      });
      if (subscriber === "disconnected") {
        subscribeListenerConnection(listener, "conn-owner", {
          agent_id: agentId,
          conversation_id: conversationId,
        });
        socket.send = (data) => {
          if (JSON.parse(data).delta?.message_type === "client_tool_end") {
            runtime.turnLifecycle.requestCancellation({ cause: "transport" });
          }
        };
      }
      streamSpy.mockResolvedValueOnce(
        new Stream<LettaStreamingResponse>(async function* () {
          yield {
            message_type: "approval_request_message",
            id: "message-read",
            date: "2026-01-01T00:00:00Z",
            run_id: "run-read",
            tool_call: {
              tool_call_id: "call-read",
              name: "Read",
              arguments: JSON.stringify({ file_path: path }),
            },
          };
          yield {
            message_type: "stop_reason",
            stop_reason: "requires_approval",
            run_id: "run-read",
          };
        }, new AbortController()),
      );
      const settlement = Promise.withResolvers<string>();
      await recoverRecordedTurns(listener, {
        store,
        backend: recoveryBackend,
        processTurn,
        resume: async () => ({
          pendingApproval,
          pendingApprovals: [pendingApproval],
          messageHistory: [],
        }),
        canRecover: async () => true,
        acquireClaim: (owner, lost) =>
          acquireRecoveryClaim(owner, lost, {
            request: async (_, { action }) => {
              if (action === "complete" || action === "release")
                settlement.resolve(action);
              return {
                token: "token",
                fence: 1,
                expires_at: Date.now() + 15_000,
                completed: true,
              };
            },
          }),
        setCwd: () => {},
      });
      const action = await settlement.promise;
      if (subscriber === "disconnected") {
        expect(action).toBe("release");
        expect(
          createTurnFinishedStore().read(agentId, conversationId),
        ).toBeNull();
        expect(store.read(agentId, conversationId)).toMatchObject({
          recoveryClaimCompletion: { state: "running" },
          results: [
            {
              tool_call_id: "call-read",
              status: "success",
              tool_return: expect.stringContaining("recovered contents"),
            },
          ],
        });
        return;
      }
      expect(action).toBe("complete");
      expect(streamSpy.mock.calls[1]?.[1]).toMatchObject({
        messages: [
          {
            type: "approval",
            approvals: [
              {
                tool_call_id: "call-read",
                status: "success",
                tool_return: expect.stringContaining("recovered contents"),
              },
            ],
          },
        ],
      });
      expect(runtime.pendingInterruptedResults).toBeNull();
    } finally {
      await cleanup();
    }
  },
  15_000,
);

test.each(["unstarted", "settled during setup"] as const)(
  "restart without sync preserves %s work and wakes blocked journal input",
  async (scenario) => {
    const {
      directory,
      agentId,
      conversationId,
      listener,
      streamSpy,
      recoveryBackend,
      processTurn,
      cleanup,
    } = await setupRecovery();
    const state = await ListenerStateStore.open({
      configRoot: directory.path,
      serverUrl: "test",
    });
    const unbind = bindTurnJournal(
      state,
      defaultInterruptedTurnDirectory(),
      defaultTurnFinishedDirectory(),
    );
    try {
      settingsManager.setToolsetPreference(agentId, "default");
      await JournalInputLedger.attach(
        state,
        listener.acceptedInputDispositionLedger,
      );
      const runtime = getOrCreateScopedRuntime(
        listener,
        agentId,
        conversationId,
      );
      runtime.skillSources = [];
      const store = createInterruptedTurnStore();
      const path = directory.createFile("pending.txt", "new contents");
      const pendingApprovals = ["saved", "unstarted", "started"].map(
        (toolCallId) => ({
          toolCallId,
          toolName: "Read",
          toolArgs: JSON.stringify({ file_path: path }),
        }),
      );
      store.write({
        agentId,
        conversationId,
        runId: "run-first",
        workingDirectory: directory.path,
        requestOtid: "request-first",
        toolCallIds: pendingApprovals.map((a) => a.toolCallId),
        unstartedToolCallIds: ["unstarted"],
        results: [
          {
            type: "tool",
            tool_call_id: "saved",
            status: "success",
            tool_return: "original contents",
          },
        ],
      });
      const identity = { domain: "input" as const, id: "later" };
      const incoming: IncomingMessage = {
        type: "message",
        agentId,
        conversationId,
        noCoalesce: true,
        processOwnedTurn: true,
        durableInputIdentities: [identity],
        messages: [
          {
            role: "user",
            content: "next",
            client_message_id: identity.id,
            otid: identity.id,
          },
        ],
      };
      const admission = reserveInputDisposition(runtime, identity);
      if (admission.kind !== "reserved")
        throw new Error("Expected reservation");
      expect(
        await commitAdmittedInput(runtime, admission.reservation, "queued", {
          incoming,
        }),
      ).toBe(true);
      expect(enqueueInboundUserMessage(runtime, incoming)).toBe(true);
      expect((await prepareCommittedQueuedTurn(runtime))()).toBeNull();
      const order: string[] = [];
      listener.scheduleRestoredQueuePumps = createRestoredQueuePumpWake(
        listener,
        connectionOptions(),
        async (queued) => {
          order.push(queued.messages[0]?.otid ?? "missing");
        },
      );
      let checkpoint: ReturnType<typeof store.read> = null;
      let replaced = false;
      if (scenario === "settled during setup") {
        listener.serviceCommandHandler = async () => {
          const lineageId = store.read(agentId, conversationId)
            ?.recoveryClaimCompletion?.lineageId;
          if (lineageId && !replaced) {
            store.mergeSettledRecoveryResult({
              agentId,
              conversationId,
              lineageId,
              result: {
                type: "tool",
                tool_call_id: "unstarted",
                status: "success",
                tool_return: "already settled",
              },
            });
            replaced = true;
          }
          return { kind: "runtime_tools_published", transient: false };
        };
      }
      const recover = () =>
        recoverRecordedTurns(listener, {
          store,
          backend: recoveryBackend,
          processTurn: (...args) => {
            checkpoint = store.read(agentId, conversationId);
            return processTurn(...args);
          },
          resume: async () => ({
            pendingApproval: pendingApprovals[0] ?? null,
            pendingApprovals,
            messageHistory: [],
          }),
          canRecover: async () => true,
          acquireClaim: (owner, lost) =>
            acquireRecoveryClaim(owner, lost, {
              request: async (_, { action }) => {
                if (action !== "renew") order.push(action);
                return {
                  token: "token",
                  fence: 1,
                  expires_at: Date.now() + 15000,
                  completed: true,
                };
              },
            }),
        });
      await recover();
      await drainJournalExecutors(listener);
      if (scenario === "settled during setup") {
        expect(order).toEqual(["acquire", "release"]);
        expect(streamSpy).not.toHaveBeenCalled();
        expect(runtime.turnLifecycle.kind).toBe("idle");
        order.length = 0;
        await recover();
        await drainJournalExecutors(listener);
      }
      await runtime.messageQueue;
      expect(order).toEqual(["acquire", "complete", "later"]);
      const exact = {
        tool_call_id: "unstarted",
        status: "success",
        tool_return:
          scenario === "unstarted"
            ? expect.stringContaining("new contents")
            : "already settled",
      };
      expect(checkpoint).toMatchObject({
        unstartedToolCallIds: [],
        settledRecoveryEffects: [{ result: exact }],
      });
      expect(streamSpy.mock.calls[0]?.[1]).toMatchObject({
        messages: [
          {
            type: "approval",
            otid: "request-first",
            approvals: [
              { tool_call_id: "saved", tool_return: "original contents" },
              exact,
              { tool_call_id: "started", approve: false },
            ],
          },
        ],
      });
      expect(runtime.queueRuntime.isEmpty).toBe(true);
    } finally {
      unbind();
      await state.close();
      await cleanup();
    }
  },
);

test.each(["requires_approval", "end_turn", "deferred terminal"] as const)(
  "runtime_start replay during claim acquisition preserves %s recovery",
  async (scenario) => {
    const deferred = scenario === "deferred terminal";
    const stopReason = deferred ? "requires_approval" : scenario;
    const retries = createRecoveryScheduler();
    const {
      directory,
      agentId,
      conversationId,
      listener,
      socket,
      streamSpy,
      recoveryBackend,
      processTurn,
      cleanup,
    } = await setupRecovery(stopReason);
    const state = await ListenerStateStore.open({
      configRoot: directory.path,
      serverUrl: "test",
    });
    const unbind = bindTurnJournal(
      state,
      defaultInterruptedTurnDirectory(),
      defaultTurnFinishedDirectory(),
    );
    const status = spyOn(agentApi, "getAgentRuntimeStatus").mockResolvedValue({
      agent_id: agentId,
      snapshot_at: Date.now(),
      statuses: [
        {
          conversation_id: conversationId,
          state: "IDLE",
          loop_state: null,
          active_run_ids: [],
          last_activity_at: Date.now(),
        },
      ],
    });
    try {
      await JournalInputLedger.attach(
        state,
        listener.acceptedInputDispositionLedger,
      );
      const runtime = getOrCreateScopedRuntime(
        listener,
        agentId,
        conversationId,
      );
      const store = createInterruptedTurnStore();
      const approval = {
        toolCallId: "call-read",
        toolName: "Read",
        toolArgs: "{}",
      };
      const pendingApproval =
        stopReason === "requires_approval" ? approval : null;
      const resume = async () => ({
        pendingApproval,
        pendingApprovals: pendingApproval ? [pendingApproval] : [],
        messageHistory: [],
      });
      const identity = { domain: "input" as const, id: "recovered" };
      if (deferred) {
        const admission = reserveInputDisposition(runtime, identity);
        if (admission.kind !== "reserved")
          throw new Error("Expected reservation");
        expect(
          await commitAdmittedInput(runtime, admission.reservation, "started", {
            incoming: {
              type: "message",
              messages: [
                { role: "user", content: "resume", otid: identity.id },
              ],
            },
          }),
        ).toBe(true);
      }
      store.write({
        durableInputIdentities: deferred ? [identity] : undefined,
        terminalConsumerIds: deferred ? ["test"] : undefined,
        agentId,
        conversationId,
        runId: "run-first",
        workingDirectory: directory.path,
        requestOtid: "request-first",
        toolCallIds: pendingApproval ? [approval.toolCallId] : [],
        results: pendingApproval
          ? [
              {
                tool_call_id: approval.toolCallId,
                status: "success",
                tool_return: "saved result",
              },
            ]
          : [],
      });
      const actions: string[] = [];
      const replayStartup = () =>
        handleRuntimeStartCommand(
          {
            type: "runtime_start",
            request_id: "replay",
            agent_id: agentId,
            conversation_id: conversationId,
            recover_approvals: true,
            skill_sources: [],
            cwd: directory.path,
          },
          {
            runtime: listener,
            connectionId: "conn-owner",
            socket: socket as unknown as WebSocket,
            getOrCreateScopedRuntime,
            runDetachedListenerTask,
            safeSocketSend,
            replaySyncStateForRuntime: (owner, writer, scope, opts) =>
              replaySyncStateForRuntime(owner, writer, scope, {
                ...opts,
                recoverApprovalStateForSync: (scoped, target, _, options) =>
                  recoverApprovalStateForSync(
                    scoped,
                    target,
                    { getResumeDataFromBackend: resume },
                    options,
                  ),
              }),
          },
        );
      await recoverRecordedTurns(listener, {
        store,
        scheduleRetry: retries.scheduleRetry,
        backend: recoveryBackend,
        processTurn,
        resume,
        acquireClaim: (owner, lost) =>
          acquireRecoveryClaim(owner, lost, {
            request: async (_, { action }) => {
              actions.push(action);
              if (action === "acquire") {
                expect(runtime.turnLifecycle.snapshot().kind).toBe(
                  "recovering",
                );
                await replayStartup();
                expect(listener.conversationRuntimes.get(runtime.key)).toBe(
                  runtime,
                );
              }
              return {
                token: "token",
                fence: 1,
                expires_at: Date.now() + 15000,
                completed: true,
              };
            },
          }),
      });
      await drainJournalExecutors(listener);
      expect(socket.sent).toContainEqual(
        expect.objectContaining({
          type: "runtime_start_response",
          success: true,
        }),
      );
      if (deferred) {
        await settleTurnOutput(runtime);
        expect(actions).toEqual(["acquire", "release"]);
        expect(retries.delays).toEqual([5000]);
        expect(socket.sent).toContainEqual(
          expect.objectContaining({
            type: "turn_finished",
            terminal_consumer_ids: ["test"],
          }),
        );
        return;
      }
      expect(store.read(agentId, conversationId)).toBeNull();
      if (pendingApproval) {
        expect(actions).toEqual(["acquire", "complete"]);
        expect(streamSpy).toHaveBeenCalledTimes(1);
        expect(streamSpy.mock.calls[0]?.[1]).toMatchObject({
          messages: [
            {
              type: "approval",
              approvals: [
                {
                  tool_call_id: approval.toolCallId,
                  tool_return: "saved result",
                },
              ],
            },
          ],
        });
      } else {
        expect(actions).toEqual(["acquire", "release"]);
        expect(streamSpy).not.toHaveBeenCalled();
      }
      expect(listener.conversationRuntimes.has(runtime.key)).toBe(false);
    } finally {
      status.mockRestore();
      unbind();
      await state.close();
      await cleanup();
    }
  },
);

test("a failed reconnect recovery leaves the previous attempt pinned until it exits", async () => {
  const { listener, agentId, conversationId, directory, cleanup } =
    await setupRecovery();
  const scope = { agentId, conversationId };
  try {
    const store = createInterruptedTurnStore();
    store.write({
      ...scope,
      runId: "run-first",
      workingDirectory: directory.path,
      requestOtid: "request-first",
      toolCallIds: [],
      results: [],
    });
    const runtime = getOrCreateScopedRuntime(listener, agentId, conversationId);
    await recoverRecordedTurns(
      listener,
      {
        store,
        canRecover: async () => {
          listener.connectionGeneration = "next-generation";
          await expect(
            recoverRecordedTurns(
              listener,
              {
                store,
                canRecover: async () => {
                  expect(evictConversationRuntimeIfIdle(runtime)).toBe(false);
                  throw new Error("ownership check failed");
                },
              },
              scope,
            ),
          ).rejects.toThrow("ownership check failed");
          expect(listener.conversationRuntimes.get(runtime.key)).toBe(runtime);
          return false;
        },
      },
      scope,
    );
    expect(listener.conversationRuntimes.has(runtime.key)).toBe(false);
    expect(store.read(agentId, conversationId)?.runId).toBe("run-first");
  } finally {
    await cleanup();
  }
});
