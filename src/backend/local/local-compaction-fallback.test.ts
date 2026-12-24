import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { ConversationMessageCreateBody } from "@/backend";
import type { HeadlessTurnExecutor } from "@/backend/dev/headless-turn-executor";
import { formatLocalMessagesForSummary } from "@/backend/local/compaction-transcript";
import { LocalBackend } from "@/backend/local/local-backend";
import {
  emptyLocalUsage,
  type LocalToolResultMessage,
} from "@/backend/local/local-message";
import type { LocalStore } from "@/backend/local/local-store";

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
  }
}

function lettaStreamFromChunks(
  chunks: LettaStreamingResponse[],
): Stream<LettaStreamingResponse> {
  const controller = new AbortController();
  return {
    controller,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function assistantMessage(input: {
  content: AssistantMessage["content"];
  stopReason: AssistantMessage["stopReason"];
  responseId: string;
}): AssistantMessage {
  return {
    role: "assistant",
    content: input.content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    responseId: input.responseId,
    usage: emptyLocalUsage(),
    stopReason: input.stopReason,
    timestamp: Date.now(),
  };
}

function turnExecutor(): HeadlessTurnExecutor {
  return {
    async execute() {
      return lettaStreamFromChunks([
        {
          message_type: "assistant_message",
          content: [{ type: "text", text: "ok" }],
        } as LettaStreamingResponse,
        {
          message_type: "stop_reason",
          stop_reason: "end_turn",
        } as LettaStreamingResponse,
      ]);
    },
  };
}

test("normalizes tool result controls in full and truncated compaction transcripts", () => {
  const toolResult: LocalToolResultMessage = {
    id: "result-1",
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "Shell",
    content: [
      {
        type: "text",
        text: `a\u0000b\u007fc\u0085dé\t中\n🙂\rZ${"x".repeat(200)}`,
      },
    ],
    isError: false,
    timestamp: 0,
  };
  const expected = "a b c dé\t中\n🙂\rZ";
  const full = formatLocalMessagesForSummary([toolResult]);
  const truncated = formatLocalMessagesForSummary([toolResult], {
    maxChars: 100,
  });

  expect(truncated.length).toBeLessThan(full.length);
  expect(full).toContain(expected);
  expect(truncated).toContain(expected);
});

describe("local compaction fallback keeps custom prompt", () => {
  test("leaves empty history unchanged when full compaction cannot reduce context", async () => {
    const storageDir = await mkdtemp(
      join(tmpdir(), "local-compaction-irreducible-"),
    );
    const complete = async (): Promise<AssistantMessage> =>
      assistantMessage({
        responseId: "irreducible-summary",
        stopReason: "stop",
        content: [{ type: "text", text: "Nothing to compact." }],
      });
    const backend = new LocalBackend({
      storageDir,
      executor: turnExecutor(),
      complete,
      memfsEnabled: false,
    });
    const agent = await backend.createAgent({ name: "Local" } as never);
    const conversation = await backend.createConversation({
      agent_id: agent.id,
    } as never);

    await expect(
      backend.compactConversationMessages(conversation.id, {
        agent_id: agent.id,
      } as never),
    ).rejects.toThrow("Irreducible context");

    const messages = await backend.listConversationMessages(conversation.id, {
      agent_id: agent.id,
      order: "asc",
    } as never);
    expect(messages.getPaginatedItems()).toHaveLength(0);

    await rm(storageDir, { recursive: true, force: true });
  });

  test("pressure compaction requires the full request to fit the threshold", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-pressure-budget-"));
    let summaryCalls = 0;
    const backend = new LocalBackend({
      storageDir,
      executor: turnExecutor(),
      complete: async () => {
        summaryCalls++;
        return assistantMessage({
          responseId: "pressure-summary",
          stopReason: "stop",
          content: [{ type: "text", text: "Compacted summary." }],
        });
      },
      memfsEnabled: false,
    });
    try {
      const agent = await backend.createAgent({ name: "Local" } as never);
      const conversation = await backend.createConversation({
        agent_id: agent.id,
      } as never);
      for (let turn = 0; turn < 2; turn++) {
        await drain(
          await backend.createConversationMessageStream(conversation.id, {
            agent_id: agent.id,
            messages: [{ role: "user", content: "remember this ".repeat(100) }],
          } as ConversationMessageCreateBody),
        );
      }
      const compact = (systemPrompt: string) =>
        (
          backend as unknown as {
            compactForContextPressure: (
              input: unknown,
              pressure: unknown,
            ) => Promise<unknown>;
          }
        ).compactForContextPressure(
          {
            conversationId: conversation.id,
            agentId: agent.id,
            systemPrompt,
            clientTools: [{ name: "Bash", description: "x".repeat(500) }],
          },
          {
            contextWindow: 1000,
          },
        );
      const before = await backend.listConversationMessages(conversation.id, {
        agent_id: agent.id,
      } as never);
      expect(await compact("x".repeat(2500))).toBeNull();
      expect(summaryCalls).toBe(0);
      const after = await backend.listConversationMessages(conversation.id, {
        agent_id: agent.id,
      } as never);
      expect(after.getPaginatedItems()).toEqual(before.getPaginatedItems());
      expect(await compact("short prompt")).not.toBeNull();
      expect(summaryCalls).toBe(1);
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("irreducible pressure compaction preserves old history without warning", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "local-pressure-keep-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const backend = new LocalBackend({
        storageDir,
        executor: turnExecutor(),
        memfsEnabled: false,
        complete: async () =>
          assistantMessage({
            responseId: "large-pressure-summary",
            stopReason: "stop",
            content: [{ type: "text", text: "x".repeat(8000) }],
          }),
      });
      const agent = await backend.createAgent({
        name: "Local",
        model_settings: { context_window_limit: 1000 },
      } as never);
      const conversation = await backend.createConversation({
        agent_id: agent.id,
      } as never);
      const local = backend as unknown as {
        store: LocalStore;
        compactForContextPressure: (
          input: unknown,
          pressure: unknown,
        ) => Promise<unknown>;
      };
      local.store.compactConversationAll({
        conversationId: conversation.id,
        agentId: agent.id,
        summary: "x".repeat(8000),
        packedSummary: "x".repeat(8000),
        remainingMessages: [
          {
            ...assistantMessage({
              responseId: "latest-pressure",
              stopReason: "toolUse",
              content: [
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "Shell",
                  arguments: { command: "pwd" },
                },
              ],
            }),
            id: "latest-pressure",
          },
        ],
      });
      const before = local.store.listLocalMessages(conversation.id, agent.id);
      const result = await local.compactForContextPressure(
        {
          conversationId: conversation.id,
          agentId: agent.id,
          systemPrompt: "",
          clientTools: [],
        },
        {
          contextWindow: 1000,
        },
      );
      expect(result).toBeNull();
      expect(local.store.listLocalMessages(conversation.id, agent.id)).toEqual(
        before,
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await rm(storageDir, { recursive: true, force: true });
    }
  });
});
