import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import * as approvalRead from "@/agent/check-approval";
import * as memoryPostTurnSync from "@/agent/memory-post-turn-sync";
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
  { retriesPerStep = 0, toolCallIds = ["call-read"] } = {},
) {
  const storageDir = await mkdtemp(join(tmpdir(), "listener-cont-fail-"));
  const sync = spyOn(
    memoryPostTurnSync,
    "syncAttachedRepositoriesAfterTurn",
  ).mockResolvedValue([]);
  const backend = new LocalBackend({
    storageDir,
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  const path = join(storageDir, "input.txt");
  await writeFile(path, "file contents");
  let runtime: ConversationRuntime | null = null;
  const bodies: Array<{ messages?: unknown[] }> = [];
  const continuationIndex = retriesPerStep + toolCallIds.length;
  const request = spyOn(
    backend,
    "createConversationMessageStream",
  ).mockImplementation(async (_conversationId, body) => {
    const requestIndex = bodies.length;
    bodies.push(body as { messages?: unknown[] });
    if (
      requestIndex < retriesPerStep ||
      (requestIndex > continuationIndex &&
        requestIndex < continuationIndex + retriesPerStep)
    ) {
      return chunkStream(`run-retry-${bodies.length}`, [
        { message_type: "stop_reason", stop_reason: "llm_api_error" },
      ]);
    }
    const toolCallId = toolCallIds[requestIndex - retriesPerStep];
    if (toolCallId) {
      return chunkStream(`run-tool-${bodies.length}`, [
        {
          message_type: "approval_request_message",
          id: `message-${toolCallId}`,
          date: "2026-10-20T00:00:00Z",
          tool_call: {
            tool_call_id: toolCallId,
            name: "Read",
            arguments: JSON.stringify({ file_path: path }),
          },
        },
        { message_type: "stop_reason", stop_reason: "requires_approval" },
      ]);
    }
    if (requestIndex === continuationIndex && runtime) {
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
      continuationInput: bodies[continuationIndex]?.messages,
      requestCount: request.mock.calls.length,
      nextInput: bodies[firstTurnRequestCount]?.messages ?? [],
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

function expectApprovalResultsBeforeUserInput(
  nextInput: unknown[],
  toolCallId = "call-read",
) {
  expect(nextInput[0]).toEqual(
    expect.objectContaining({
      type: "approval",
      approvals: [
        expect.objectContaining({
          type: "tool",
          tool_call_id: toolCallId,
          status: "success",
        }),
      ],
    }),
  );
  expect(nextInput.at(-1)).toEqual(
    expect.objectContaining({ role: "user", content: "what did it say?" }),
  );
}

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

test("a failed second continuation only resends its own tool results", async () => {
  const result = await runApprovalContinuation(
    () => {
      throw new Error("continuation send failed");
    },
    { toolCallIds: ["call-first-step", "call-second-step"] },
  );

  expect(result.requestCount).toBe(4);
  expect(result.parkedAfterFailure).toEqual([
    expect.objectContaining({
      tool_call_id: "call-second-step",
      status: "success",
    }),
  ]);
  expectApprovalResultsBeforeUserInput(result.nextInput, "call-second-step");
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
    { retriesPerStep: 3 },
  );

  expect(result.continuationInput?.[0]).toMatchObject({
    type: "approval",
    approvals: [{ type: "tool", tool_call_id: "call-read", status: "success" }],
  });
  expect(result.firstTurnRequestCount).toBe(8);
}, 30_000);
