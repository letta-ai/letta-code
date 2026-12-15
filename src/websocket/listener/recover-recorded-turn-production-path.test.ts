import { expect, mock, spyOn, test } from "bun:test";
import { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import WebSocket from "ws";
import { __testSetBackend } from "@/backend";
import { FakeHeadlessBackend } from "@/backend/dev/fake-headless-backend";
import { settingsManager } from "@/settings-manager";
import { TestDirectory } from "@/test-utils/test-fs";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  commitInputDisposition,
  ordinaryInputIdentity,
  reserveInputDisposition,
} from "./input-disposition";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { recoverRecordedTurns } from "./recover-recorded-turn";
import { acquireRecoveryClaim } from "./recovery-ownership";
import { setActiveRuntime } from "./runtime";
import { handleIncomingMessage } from "./turn";
import { createTurnFinishedStore } from "./turn-finished-replay";
import type { StartListenerOptions } from "./types";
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

async function setupRecovery() {
  const directory = new TestDirectory();
  const originalHome = process.env.HOME;
  const agentId = "agent-production-recovery";
  const conversationId = "default";
  process.env.HOME = directory.path;
  await settingsManager.reset();

  const backend = new FakeHeadlessBackend(agentId, undefined, {
    storageDir: directory.createDir("backend"),
  });
  const streamSpy = spyOn(backend, "createConversationMessageStream");
  const retrieveAgentSpy = spyOn(backend, "retrieveAgent");
  const recoveryBackend = {
    retrieveAgent: backend.retrieveAgent.bind(backend),
    retrieveRun: async (runId: string) => ({ id: runId, status: "running" }),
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
    await settingsManager.initialize();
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
      await settingsManager.initialize();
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
