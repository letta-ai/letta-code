import { expect, test } from "bun:test";
import {
  type AssistantMessage,
  type Model,
  normalizeContext,
  type TextContent,
  type ToolCall,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { emptyLocalUsage } from "@/backend/local/local-message";
import { isRecord } from "@/utils/type-guards";

function text(
  value: string,
  phase: "commentary" | "final_answer",
): TextContent {
  return {
    type: "text",
    text: value,
    textSignature: JSON.stringify({ v: 1, id: `msg_${value}`, phase }),
  };
}

function call(id: string): ToolCall {
  return {
    type: "toolCall",
    id: `${id}|fc_${id}`,
    name: "lookup",
    arguments: {},
  };
}

function result(id: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call(id).id,
    toolName: "lookup",
    content: [{ type: "text", text: id }],
    isError: false,
    timestamp: 2,
  };
}

function outputText(value: string, phase?: string) {
  return {
    type: "message",
    id: `msg_${value}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: value, annotations: [] }],
    ...(phase && { phase }),
  };
}

test.each([
  ["opencode-go", "muse-spark-1.2-contributor", undefined],
  ["openrouter", "meta/muse-spark-1.3", undefined],
  ["meta", "muse-ember-1.0", undefined],
  ["openai", "gpt-5.5", "commentary"],
  ["openai-compatible", "example-model", "commentary"],
] as const)(
  "replays commentary around tool calls for %s/%s",
  async (provider, id, betweenPhase) => {
    const model: Model<"openai-responses"> = {
      api: "openai-responses",
      provider,
      id,
      name: id,
      baseUrl: "https://example.invalid/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    };
    const reasoning = {
      type: "reasoning",
      id: "rs_1",
      summary: [],
      encrypted_content: "opaque",
    };
    const assistant: AssistantMessage = {
      role: "assistant",
      api: model.api,
      provider,
      model: id,
      content: [
        text("before", "commentary"),
        call("a"),
        text("between", "commentary"),
        call("b"),
        {
          type: "thinking",
          thinking: "",
          thinkingSignature: JSON.stringify(reasoning),
        },
        text("final", "final_answer"),
      ],
      stopReason: "toolUse",
      usage: emptyLocalUsage(),
      timestamp: 1,
    };
    const context = normalizeContext({
      messages: [
        assistant,
        result("a"),
        result("b"),
        {
          ...assistant,
          content: [text("next", "commentary")],
          stopReason: "stop",
          timestamp: 3,
        },
      ],
    });
    let input: unknown;
    await streamSimple(model, context, {
      apiKey: "unused-test-key",
      onPayload(payload) {
        if (isRecord(payload))
          input = JSON.parse(JSON.stringify(payload.input));
        throw new Error("Captured replay before inference");
      },
    }).result();
    const outputCall = (callId: string) => ({
      type: "function_call",
      id: `fc_${callId}`,
      call_id: callId,
      name: "lookup",
      arguments: "{}",
    });
    expect(input).toEqual([
      outputText("before", "commentary"),
      outputCall("a"),
      outputText("between", betweenPhase),
      outputCall("b"),
      reasoning,
      outputText("final", "final_answer"),
      { type: "function_call_output", call_id: "a", output: "a" },
      { type: "function_call_output", call_id: "b", output: "b" },
      outputText("next", "commentary"),
    ]);
  },
);
