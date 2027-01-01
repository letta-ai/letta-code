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
import { openListenerConnection } from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createIncomingMessage } from "./inbound-dispatch";
import { createRuntime } from "./lifecycle";
import { handleIncomingMessage } from "./turn";

type StopReason = "llm_api_error" | "requires_approval" | "end_turn";
type TurnOutcome =
  | StopReason
  | APIError
  | { stopReason: StopReason; errorDetail: string; errorType?: string };

async function runTurn(outcomes: TurnOutcome[], logs?: string[]) {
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
    const transport = {
      kind: "local" as const,
      bufferedAmount: 0,
      isOpen: () => true,
      send: () => {},
    };
    if (logs) {
      openListenerConnection({
        runtime: runtime.listener,
        connectionId: "conn-test",
        writer: transport,
        options: {
          connectionId: "conn-test",
          wsUrl: "ws://test",
          deviceId: "device-1",
          connectionName: "test",
          onConnected: () => {},
          onDisconnected: () => {},
          onError: () => {},
          onLog: (line) => logs.push(line),
        },
      });
    }
    const input = createIncomingMessage(
      { agent_id: agent.id, conversation_id: conversation.id },
      {
        kind: "create_message",
        messages: [{ role: "user", content: "Read the file." }],
      },
      undefined,
      { request_id: "request-test" },
    );
    input.receivedAt = Date.now() - 200;
    await handleIncomingMessage(input, transport, runtime);
    if (logs) {
      expect(logs).toHaveLength(1);
      const timing = JSON.parse(logs[0] ?? "");
      expect(timing.conversation_id).toBe(conversation.id);
      expect(timing.otid).toBe(request.mock.calls[0]?.[1].messages?.[0]?.otid);
    }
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

test("preparation is measured once across pre-stream retries", async () => {
  const logs: string[] = [];
  const error = new APIConnectionError({ cause: new Error("socket hang up") });
  expect(await runTurn([error, "end_turn"], logs)).toEqual({
    stopReason: "end_turn",
    attempts: 2,
  });
  const timing = JSON.parse(logs[0] ?? "");
  expect(timing.event).toBe("listener_turn_prep");
  expect(timing.request_id).toBe("request-test");
  expect(timing.queue_wait_ms).toBeGreaterThanOrEqual(200);
  expect(timing.memfs_sync_ms).toBeGreaterThanOrEqual(0);
  expect(timing.warmup_ms).toBeGreaterThanOrEqual(timing.memfs_sync_ms);
  expect(timing.reminders_and_mcp_ms).toBeGreaterThanOrEqual(0);
  expect(timing.tool_context_ms).toBeGreaterThanOrEqual(0);
  expect(timing.total_turn_prep_ms).toBeGreaterThanOrEqual(
    timing.prepare_listener_turn_ms,
  );
  expect(timing.queue_to_send_ms).toBe(
    timing.queue_wait_ms + timing.total_turn_prep_ms,
  );
});
