import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIError } from "@letta-ai/letta-client/core/error";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import * as repositorySync from "@/agent/attached-repository-git-sync";
import * as approvalRead from "@/agent/check-approval";
import { __testSetBackend } from "@/backend";
import * as agentApi from "@/backend/api/agents";
import { LocalBackend } from "@/backend/local/local-backend";
import { settingsManager } from "@/settings-manager";
import {
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { setActiveRuntime } from "./runtime";
import { handleIncomingMessage } from "./turn";
import type { ConversationRuntime } from "./types";

function chunkStream(
  runId: string,
  chunks: Array<Record<string, unknown>>,
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const [index, chunk] of chunks.entries()) {
        yield { run_id: runId, seq_id: index + 1, ...chunk };
      }
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

async function runApprovalContinuation(
  continueTurn: (
    runtime: ConversationRuntime,
  ) => Stream<LettaStreamingResponse>,
  retriesPerStep = 0,
) {
  const storageDir = await mkdtemp(join(tmpdir(), "listener-cont-fail-"));
  const sync = spyOn(
    repositorySync,
    "syncPendingAttachedRepositoryCommitsAfterTurn",
  ).mockResolvedValue({ results: [] });
  const backend = new LocalBackend({
    storageDir,
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  const path = join(storageDir, "input.txt");
  await writeFile(path, "file contents");
  let runtime: ConversationRuntime | null = null;
  const bodies: Array<{ messages?: unknown[] }> = [];
  const request = spyOn(
    backend,
    "createConversationMessageStream",
  ).mockImplementation(async (_conversationId, body) => {
    bodies.push(body as { messages?: unknown[] });
    const stepRequest = bodies.length - retriesPerStep;
    if (
      stepRequest <= 0 ||
      (stepRequest > 2 && stepRequest <= 1 + retriesPerStep)
    ) {
      return chunkStream(`run-retry-${bodies.length}`, [
        { message_type: "stop_reason", stop_reason: "llm_api_error" },
      ]);
    }
    if (stepRequest === 1) {
      return chunkStream("run-tool", [
        {
          message_type: "approval_request_message",
          id: "message-tool",
          date: "2026-10-20T00:00:00Z",
          tool_call: {
            tool_call_id: "call-read",
            name: "Read",
            arguments: JSON.stringify({ file_path: path }),
          },
        },
        { message_type: "stop_reason", stop_reason: "requires_approval" },
      ]);
    }
    if (stepRequest === 2 && runtime) {
      return continueTurn(runtime);
    }
    return chunkStream("run-next", [
      { message_type: "stop_reason", stop_reason: "end_turn" },
    ]);
  });
  const socket = {
    kind: "local" as const,
    bufferedAmount: 0,
    isOpen: () => true,
    send: () => {},
  };
  try {
    __testSetBackend(backend);
    await settingsManager.initialize();
    const agent = await backend.createAgent({
      name: "Continuation failure",
      model: "anthropic/claude-sonnet-4-6",
    });
    settingsManager.setMemfsEnabled(agent.id, false);
    const conversation = await backend.createConversation({
      agent_id: agent.id,
    });
    const listener = createRuntime();
    const scoped = getOrCreateScopedRuntime(
      listener,
      agent.id,
      conversation.id,
    );
    runtime = scoped;
    setActiveRuntime(listener);
    const options = {
      connectionId: "continuation-failure-test",
      wsUrl: "ws://test",
      deviceId: "test",
      connectionName: "Test",
      onConnected: () => {},
      onDisconnected: () => {},
      onError: () => {},
    };
    openListenerConnection({
      runtime: listener,
      connectionId: options.connectionId,
      writer: socket,
      options,
    }).initialized = true;
    subscribeListenerConnection(listener, options.connectionId, {
      agent_id: agent.id,
      conversation_id: conversation.id,
    });
    const send = (content: string) =>
      handleIncomingMessage(
        {
          type: "message",
          agentId: agent.id,
          conversationId: conversation.id,
          messages: [{ role: "user", content }],
        },
        socket,
        scoped,
      );

    await send("read the file");
    const parkedAfterFailure = scoped.pendingInterruptedResults;
    const firstTurnRequestCount = bodies.length;
    await send("what did it say?");

    return {
      parkedAfterFailure,
      firstTurnRequestCount,
      continuationInput: bodies[retriesPerStep + 1]?.messages,
      requestCount: request.mock.calls.length,
      nextInput: bodies[2]?.messages ?? [],
      finalLifecycle: scoped.turnLifecycle.kind,
    };
  } finally {
    request.mockRestore();
    sync.mockRestore();
    __testSetBackend(null);
    setActiveRuntime(null);
    await rm(storageDir, { recursive: true, force: true });
  }
}

function expectApprovalResultsBeforeUserInput(nextInput: unknown[]) {
  expect(nextInput[0]).toEqual(
    expect.objectContaining({
      type: "approval",
      approvals: [
        expect.objectContaining({
          type: "tool",
          tool_call_id: "call-read",
          status: "success",
        }),
      ],
    }),
  );
  expect(nextInput.at(-1)).toEqual(
    expect.objectContaining({ role: "user", content: "what did it say?" }),
  );
}

test("a non-retryable continuation failure carries tool results into the next input", async () => {
  const result = await runApprovalContinuation(() => {
    throw new APIError(
      429,
      { detail: "exceeded-quota" },
      undefined,
      new Headers(),
    );
  });

  expect(result.parkedAfterFailure).toEqual([
    expect.objectContaining({ tool_call_id: "call-read", status: "success" }),
  ]);
  expect(result.requestCount).toBe(3);
  expectApprovalResultsBeforeUserInput(result.nextInput);
  expect(result.finalLifecycle).toBe("idle");
}, 30_000);

test("a continuation aborted mid-send still carries tool results into the next input", async () => {
  const result = await runApprovalContinuation((runtime) => {
    runtime.turnLifecycle.requestCancellation({ cause: "explicit_user" });
    throw new Error("aborted");
  });

  expect(result.parkedAfterFailure).toEqual([
    expect.objectContaining({ tool_call_id: "call-read", status: "success" }),
  ]);
  expect(result.requestCount).toBe(3);
  expectApprovalResultsBeforeUserInput(result.nextInput);
  expect(result.finalLifecycle).toBe("idle");
}, 30_000);

test("a rejected approval continuation cannot deny another listener's active batch", async () => {
  const pendingApproval = {
    toolCallId: "call-other",
    toolName: "publish_file",
    toolArgs: "{}",
  };
  const resume = spyOn(
    approvalRead,
    "getResumeDataFromBackend",
  ).mockResolvedValue({
    pendingApproval,
    pendingApprovals: [pendingApproval],
    messageHistory: [],
  });
  const readStatus = spyOn(
    agentApi,
    "getAgentRuntimeStatus",
  ).mockImplementation(async (agentId, [conversationId]) => ({
    agent_id: agentId,
    snapshot_at: Date.now(),
    statuses: [
      {
        conversation_id: conversationId ?? "",
        active_harness: { connection_id: "conn-owner" },
        has_conflicting_listeners: true,
        state: "ACTIVE",
        loop_state: { status: "EXECUTING_CLIENT_SIDE_TOOL" },
        active_run_ids: ["run-other"],
        last_activity_at: Date.now(),
      },
    ],
  }));

  try {
    const result = await runApprovalContinuation((runtime) => {
      runtime.listener.connectionId = "conn-contender";
      return chunkStream("run-conflict", [
        {
          message_type: "error_message",
          error_type: "invalid_argument",
          detail:
            "Invalid tool call IDs. Expected 'call-other', but received 'call-read'.",
        },
        { message_type: "stop_reason", stop_reason: "error" },
      ]);
    });
    expect(result.requestCount).toBe(3);
    expect(result.nextInput.at(-1)).toMatchObject({
      role: "user",
      content: "what did it say?",
    });
    expect(JSON.stringify(result.nextInput)).not.toContain("call-other");
    expect(readStatus).toHaveBeenCalled();
  } finally {
    resume.mockRestore();
    readStatus.mockRestore();
  }
}, 30_000);

test("a successful approval continuation resets the provider retry budget", async () => {
  const result = await runApprovalContinuation(
    () =>
      chunkStream("run-continuation", [
        { message_type: "stop_reason", stop_reason: "llm_api_error" },
      ]),
    3,
  );

  expect(result.continuationInput?.[0]).toMatchObject({
    type: "approval",
    approvals: [{ type: "tool", tool_call_id: "call-read", status: "success" }],
  });
  expect(result.firstTurnRequestCount).toBe(8);
}, 30_000);
