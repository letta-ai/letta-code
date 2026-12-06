import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, calculateCost, type Model } from "@earendil-works/pi-ai";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import type { HeadlessTurnExecutorInput } from "@/backend/dev/headless-turn-executor";
import {
  type ProviderStreamAdapter,
  ProviderTurnExecutor,
  providerLocalMessage,
  providerStreamPart,
} from "@/backend/dev/provider-turn-executor";
import {
  emptyLocalUsage,
  type LocalAssistantMessage,
} from "@/backend/local/local-message";
import { LocalStore } from "@/backend/local/local-store";
import type { ProviderStreamPart } from "@/backend/local/local-stream-chunks";
import type { UsageStatistics } from "@/types/protocol";

function part(value: Record<string, unknown>): ProviderStreamPart {
  return value as unknown as ProviderStreamPart;
}

function input(): HeadlessTurnExecutorInput {
  return {
    conversationId: "local-conv-1",
    agentId: "agent-local-1",
    agent: {
      id: "agent-local-1",
      name: "Local",
      description: null,
      system: "",
      tags: [],
      model: "openai/gpt-5.5",
      model_settings: {},
    },
    body: { messages: [] } as never,
    history: [],
    uiMessages: [],
  };
}

async function collect(
  stream: AsyncIterable<LettaStreamingResponse>,
): Promise<LettaStreamingResponse[]> {
  const chunks: LettaStreamingResponse[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function assistantMessage(usage = emptyLocalUsage()): LocalAssistantMessage {
  return {
    id: "local-assistant-final",
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    usage,
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

describe("ProviderTurnExecutor", () => {
  test.each([
    ["ollama", 0],
    ["lmstudio", 0],
    ["llama-cpp", 0],
    ["ollama-cloud", null],
    ["openai-compatible", null],
    ["custom-provider", null],
  ] as const)(
    "reports zero or unknown cost for %s",
    async (provider, expected) => {
      const model: Model<Api> = {
        ...ANTHROPIC_MODELS["claude-sonnet-4-5"],
        provider,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const adapter: ProviderStreamAdapter = {
        async *stream() {
          yield providerStreamPart(
            part({ type: "done", reason: "stop", message: assistantMessage() }),
            model,
          );
        },
      };
      const chunks = await collect(
        await new ProviderTurnExecutor(adapter).execute(input()),
      );
      expect(
        chunks.find((chunk) => chunk.message_type === "usage_statistics"),
      ).toMatchObject({ api_cost_usd: expected });
    },
  );

  test("recalculates priced Anthropic usage including cache reads and writes", async () => {
    const model = ANTHROPIC_MODELS["claude-sonnet-4-5"];
    const usage = {
      ...emptyLocalUsage(),
      input: 100,
      output: 40,
      cacheRead: 200,
      cacheWrite: 50,
      cacheWrite1h: 20,
      totalTokens: 390,
    };
    calculateCost(model, usage);
    const expectedCost = usage.cost.total;
    usage.cost.total = 99;
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({
            type: "done",
            reason: "stop",
            message: assistantMessage(usage),
          }),
          model,
        );
      },
    };
    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    expect(usage.cost.total).toBeGreaterThan(
      usage.cost.input + usage.cost.output,
    );
    expect(
      chunks.find((chunk) => chunk.message_type === "usage_statistics"),
    ).toEqual<UsageStatistics>({
      message_type: "usage_statistics",
      step_count: 1,
      api_cost_usd: expectedCost,
      cache_write_1h_tokens: 20,
      prompt_tokens: 100,
      completion_tokens: 40,
      total_tokens: 390,
      cached_input_tokens: 200,
      cache_write_tokens: 50,
      context_tokens: 390,
    });
  });

  test("rejects malformed tool arguments before approval", async () => {
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        const message = assistantMessage();
        yield providerStreamPart(
          part({
            type: "toolcall_end",
            contentIndex: 0,
            toolCall: {
              type: "toolCall",
              id: "bad-call",
              name: "Read",
              arguments: {},
              argumentsError: "Invalid tool arguments",
            },
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({ type: "done", reason: "toolUse", message }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    expect(chunks.map((chunk) => chunk.message_type)).toEqual([
      "error_message",
      "stop_reason",
    ]);
  });

  test("groups adjacent live blocks and preserves interleaved boundaries", async () => {
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        const message = {
          ...assistantMessage(),
          content: [
            { type: "text" as const, text: "first-a" },
            { type: "text" as const, text: "first-b" },
            { type: "thinking" as const, thinking: "think-a" },
            { type: "thinking" as const, thinking: "think-b" },
            { type: "text" as const, text: "second" },
            { type: "thinking" as const, thinking: "think-c" },
          ],
        };
        yield providerStreamPart(
          part({
            type: "text_delta",
            contentIndex: 0,
            delta: "first-a",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({
            type: "text_delta",
            contentIndex: 1,
            delta: "first-b",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({
            type: "text_delta",
            contentIndex: 4,
            delta: "second",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({
            type: "thinking_delta",
            contentIndex: 2,
            delta: "think-a",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({
            type: "thinking_delta",
            contentIndex: 3,
            delta: "think-b",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({
            type: "thinking_delta",
            contentIndex: 5,
            delta: "think-c",
            partial: message,
          }),
        );
        yield providerStreamPart(
          part({ type: "done", reason: "stop", message }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    const assistantOtids = chunks
      .filter((chunk) => chunk.message_type === "assistant_message")
      .map((chunk) => (chunk as { otid?: string }).otid);
    expect(assistantOtids[0]).toBe(assistantOtids[1]);
    expect(assistantOtids[0]).not.toBe(assistantOtids[2]);

    const reasoningOtids = chunks
      .filter((chunk) => chunk.message_type === "reasoning_message")
      .map((chunk) => (chunk as { otid?: string }).otid);
    expect(reasoningOtids[0]).toBe(reasoningOtids[1]);
    expect(reasoningOtids[0]).not.toBe(reasoningOtids[2]);
  });

  test("preserves new deltas after provider-supplied start content", async () => {
    const message = {
      ...assistantMessage(),
      content: [{ type: "text" as const, text: "Initial text" }],
    };
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({ type: "text_start", contentIndex: 0, partial: message }),
        );
        const content = message.content[0];
        if (!content || content.type !== "text") {
          throw new Error("Expected text content");
        }
        content.text += " plus delta";
        yield providerStreamPart(
          part({
            type: "text_delta",
            contentIndex: 0,
            delta: " plus delta",
            partial: message,
          }),
        );
        yield providerLocalMessage(message);
        yield providerStreamPart(
          part({ type: "done", reason: "stop", message }),
        );
      },
    };
    const storageDir = await mkdtemp(join(tmpdir(), "letta-nonempty-start-"));

    try {
      const store = new LocalStore(input().agentId, { storageDir });
      const chunks = await collect(
        await new ProviderTurnExecutor(adapter).execute(input()),
      );
      const streamedText: string[] = [];
      for (const chunk of chunks) {
        store.appendStreamChunk(input().conversationId, input().agentId, chunk);
        if (chunk.message_type !== "assistant_message") continue;
        const content = "content" in chunk ? chunk.content : undefined;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          if (
            typeof block === "object" &&
            block !== null &&
            "type" in block &&
            block.type === "text" &&
            "text" in block &&
            typeof block.text === "string"
          ) {
            streamedText.push(block.text);
          }
        }
      }

      expect(streamedText.join("")).toBe(" plus delta");
      const history = new LocalStore(input().agentId, { storageDir })
        .listConversationMessages(input().conversationId, {
          agent_id: input().agentId,
          order: "asc",
        })
        .find((row) => row.message_type === "assistant_message");
      expect(history).toEqual(
        expect.objectContaining({
          content: [{ type: "text", text: "Initial text plus delta" }],
        }),
      );
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  });

  test("includes provider reasoning tokens in usage statistics", async () => {
    const finalMessage = assistantMessage({
      ...emptyLocalUsage(),
      input: 100,
      output: 40,
      totalTokens: 140,
      reasoning: 24,
    });
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({ type: "done", reason: "stop", message: finalMessage }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    const usage = chunks.find(
      (chunk) => chunk.message_type === "usage_statistics",
    ) as { reasoning_tokens?: number } | undefined;
    expect(usage?.reasoning_tokens).toBe(24);
  });

  test("uses latest total_tokens for context_tokens when provider reports usage", async () => {
    const finalMessage = assistantMessage({
      input: 100,
      output: 900,
      cacheRead: 20,
      cacheWrite: 5,
      totalTokens: 1025,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    const adapter: ProviderStreamAdapter = {
      async *stream() {
        yield providerStreamPart(
          part({ type: "done", reason: "stop", message: finalMessage }),
        );
      },
    };

    const chunks = await collect(
      await new ProviderTurnExecutor(adapter).execute(input()),
    );
    const usage = chunks.find(
      (chunk) => chunk.message_type === "usage_statistics",
    ) as { context_tokens?: number; total_tokens?: number } | undefined;

    expect(usage?.total_tokens).toBe(1025);
    expect(usage?.context_tokens).toBe(1025);
  });
});
