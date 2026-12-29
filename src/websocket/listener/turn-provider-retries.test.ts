import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APIConnectionError,
  APIError,
} from "@letta-ai/letta-client/core/error";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import * as memoryPostTurnSync from "@/agent/memory-post-turn-sync";
import { __testSetBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { settingsManager } from "@/settings-manager";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { handleIncomingMessage } from "./turn";

type StopReason = "llm_api_error" | "requires_approval" | "end_turn";
type TurnOutcome =
  | StopReason
  | APIError
  | { stopReason: StopReason; errorDetail: string; errorType?: string };

async function runTurn(outcomes: TurnOutcome[]) {
  const storageDir = await mkdtemp(join(tmpdir(), "listener-provider-retry-"));
  const path = join(storageDir, "input.txt");
  const backend = new LocalBackend({
    storageDir,
    executionMode: "deterministic",
    memfsEnabled: false,
  });
  const sync = spyOn(
    memoryPostTurnSync,
    "syncAttachedRepositoriesAfterTurn",
  ).mockResolvedValue([]);
  let nextAttempt = 0;
  const request = spyOn(
    backend,
    "createConversationMessageStream",
  ).mockImplementation(async () => {
    const attempt = nextAttempt++;
    const outcome = outcomes[attempt];
    if (outcome instanceof APIError) throw outcome;
    if (!outcome) throw new Error("Unexpected additional request");
    const stopReason =
      typeof outcome === "string" ? outcome : outcome.stopReason;
    const errorDetail =
      typeof outcome === "string" ? undefined : outcome.errorDetail;
    const errorType =
      (typeof outcome === "string" ? undefined : outcome.errorType) ??
      "llm_error";
    const runId = `run-${attempt}`;
    return {
      controller: new AbortController(),
      async *[Symbol.asyncIterator]() {
        if (errorDetail) {
          yield {
            run_id: runId,
            seq_id: 1,
            message_type: "error_message",
            error_type: errorType,
            detail: errorDetail,
          };
        }
        if (stopReason === "requires_approval") {
          yield {
            run_id: runId,
            seq_id: 1,
            message_type: "approval_request_message",
            id: `message-${attempt}`,
            date: "2026-10-20T00:00:00Z",
            tool_call: {
              tool_call_id: `call-${attempt}`,
              name: "Read",
              arguments: JSON.stringify({ file_path: path }),
            },
          };
        }
        yield {
          run_id: runId,
          seq_id: 2,
          message_type: "stop_reason",
          stop_reason: stopReason,
        };
      },
    } as unknown as Stream<LettaStreamingResponse>;
  });

  try {
    await writeFile(path, "file contents");
    __testSetBackend(backend);
    await settingsManager.initialize();
    const agent = await backend.createAgent({
      name: "Provider retry",
      model: "anthropic/claude-sonnet-4-6",
    });
    settingsManager.setMemfsEnabled(agent.id, false);
    const conversation = await backend.createConversation({
      agent_id: agent.id,
    });
    const runtime = getOrCreateScopedRuntime(
      createRuntime(),
      agent.id,
      conversation.id,
    );
    await handleIncomingMessage(
      {
        type: "message",
        agentId: agent.id,
        conversationId: conversation.id,
        messages: [{ role: "user", content: "Read the file." }],
      },
      {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send: () => {},
      },
      runtime,
    );
    return {
      stopReason: runtime.lastStopReason,
      attempts: request.mock.calls.length,
    };
  } finally {
    request.mockRestore();
    sync.mockRestore();
    __testSetBackend(null);
    await rm(storageDir, { recursive: true, force: true });
  }
}

test("a successful approval step renews the provider retry budget", async () => {
  expect(
    await runTurn([
      "llm_api_error",
      "requires_approval",
      "llm_api_error",
      "requires_approval",
      "llm_api_error",
      "requires_approval",
      "llm_api_error",
      "end_turn",
    ]),
  ).toEqual({ stopReason: "end_turn", attempts: 8 });
}, 30_000);

test("four consecutive provider failures end the step after three retries", async () => {
  expect(
    await runTurn([
      "llm_api_error",
      "llm_api_error",
      "llm_api_error",
      "llm_api_error",
      "end_turn",
    ]),
  ).toEqual({ stopReason: "llm_api_error", attempts: 4 });
}, 30_000);

test("a Cloudflare DNS failure before streaming retries the listener send", async () => {
  const error = new APIError(
    409,
    {
      error: {
        cloudflare_error: true,
        error_code: 1001,
        error_name: "dns_resolution_error",
        message: "DNS resolution failed",
      },
    },
    undefined,
    new Headers({ "retry-after": "0" }),
  );

  expect(await runTurn([error, "end_turn"])).toEqual({
    stopReason: "end_turn",
    attempts: 2,
  });
});

test("a disconnect before streaming still retries the listener send", async () => {
  const error = new APIConnectionError({ cause: new Error("socket hang up") });
  expect(await runTurn([error, "end_turn"])).toEqual({
    stopReason: "end_turn",
    attempts: 2,
  });
});

test("first-output and idle timeouts end the turn without replay", async () => {
  for (const errorDetail of [
    "Provider stream sent no output within 120s",
    "Google Vertex API error: Gemini stream sent no events for 180s",
    "Cortex stream sent no events for 60s",
  ]) {
    expect(
      await runTurn([{ stopReason: "llm_api_error", errorDetail }, "end_turn"]),
    ).toEqual({ stopReason: "llm_api_error", attempts: 1 });
  }
});

test("sanitized provider timeouts end the turn without replay", async () => {
  for (const outcome of [
    {
      stopReason: "llm_api_error" as const,
      errorType: "llm_timeout",
      errorDetail: "Provider request failed",
    },
    {
      stopReason: "llm_api_error" as const,
      errorDetail: "The model request timed out. Please retry.",
    },
  ]) {
    expect(await runTurn([outcome, "end_turn"])).toEqual({
      stopReason: "llm_api_error",
      attempts: 1,
    });
  }
});
