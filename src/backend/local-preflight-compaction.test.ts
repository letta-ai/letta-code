import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { PiStreamFunction } from "@/backend/dev/pi-stream-adapter";
import { LocalBackend } from "@/backend/local/local-backend";
import {
  emptyLocalUsage,
  type LocalMessage,
} from "@/backend/local/local-message";
import type { LocalStore } from "@/backend/local/local-store";

const CONTEXT_WINDOW = 4_000;
const REQUEST = `Please inspect the logs. ${"context ".repeat(500)}`;
const OVER_THRESHOLD: Partial<Usage> = { input: 3_500 };

type ProviderReply =
  | { calls: ToolCall[]; usage?: Partial<Usage> }
  | { text: string; usage?: Partial<Usage>; reason?: "stop" | "length" };

function assistant(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  usage: Partial<Usage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.5",
    usage: { ...emptyLocalUsage(), ...usage },
    stopReason,
    timestamp: Date.now(),
  };
}

function call(id: string): ToolCall {
  return { type: "toolCall", id, name: "Bash", arguments: { command: id } };
}

function streamOf(reply: ProviderReply): ReturnType<PiStreamFunction> {
  let events: AssistantMessageEvent[];
  let message: AssistantMessage;
  if ("calls" in reply) {
    message = assistant(reply.calls, "toolUse", reply.usage);
    events = [
      ...reply.calls.map(
        (toolCall, contentIndex): AssistantMessageEvent => ({
          type: "toolcall_end",
          contentIndex,
          toolCall,
          partial: message,
        }),
      ),
      { type: "done", reason: "toolUse", message },
    ];
  } else {
    message = assistant(
      [{ type: "text", text: reply.text }],
      reply.reason ?? "stop",
      reply.usage,
    );
    events = [];
    if (reply.text)
      events.push({
        type: "text_delta",
        contentIndex: 0,
        delta: reply.text,
        partial: message,
      });
    events.push({ type: "done", reason: reply.reason ?? "stop", message });
  }
  async function* iterator() {
    for (const event of events) yield event;
  }
  return Object.assign(iterator(), { result: async () => message });
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
  }
}

function label(message: Message | LocalMessage): string {
  if ("metadata" in message && message.metadata?.compaction) return "summary";
  if (message.role === "toolResult") return `toolResult:${message.toolCallId}`;
  if (message.role !== "assistant") return "user";
  const ids = message.content.flatMap((part) =>
    part.type === "toolCall" ? [part.id] : [],
  );
  return ids.length > 0 ? `assistant:${ids.join(",")}` : "assistant";
}

function shape(context: Context | undefined): string[] {
  return (context?.messages ?? []).map(label);
}

function requestText(context: Context | undefined): string {
  return JSON.stringify(context?.messages ?? []);
}

interface HarnessOptions {
  mode: "all" | "self_compact_all" | "sliding_window";
  replies: ProviderReply[];
  memfs?: boolean;
  contextWindow?: number;
}

async function withBackend(
  options: HarnessOptions,
  run: (harness: Awaited<ReturnType<typeof setup>>) => Promise<void>,
): Promise<void> {
  const harness = await setup(options);
  try {
    await run(harness);
  } finally {
    await rm(harness.storageDir, { recursive: true, force: true });
  }
}

function outputLimit(model: Model<string>, context: Context) {
  return clampMaxTokensToContext(
    model,
    normalizeContext(context),
    model.maxTokens,
  );
}

async function setup(options: HarnessOptions) {
  const storageDir = await mkdtemp(join(tmpdir(), "local-preflight-"));
  const memoryDir = join(storageDir, "memory");
  const outputLimits: number[] = [];
  const providerRequests: Context[] = [];
  const compactionRequests: Context[] = [];
  const backend = new LocalBackend({
    storageDir,
    memoryDir,
    memfsEnabled: options.memfs === true,
    stream: (model, context) => {
      outputLimits.push(outputLimit(model, context));
      providerRequests.push(context);
      const reply = options.replies.shift();
      if (!reply) throw new Error("Unexpected provider request");
      return streamOf(reply);
    },
    complete: async (model, context) => {
      compactionRequests.push(context);
      if (options.contextWindow && outputLimit(model, context) === 1) {
        return assistant([{ type: "text", text: "Partial" }], "length", {
          output: 1,
        });
      }
      return assistant(
        [{ type: "text", text: `Summary ${compactionRequests.length}.` }],
        "stop",
      );
    },
  });
  const agent = await backend.createAgent({
    name: "Preflight",
    system: "You are a test agent.",
    model: "openai/gpt-5.5",
    model_settings: {
      provider_type: "openai",
      context_window_limit: options.contextWindow ?? CONTEXT_WINDOW,
    },
    compaction_settings: {
      mode: options.mode,
      prompt: "Summarize the conversation now.",
    },
  } as never);
  const conversation = await backend.createConversation({
    agent_id: agent.id,
  } as never);
  const clientTools = [
    {
      name: "Bash",
      description: "Run a command",
      parameters: { type: "object", properties: {} },
    },
  ];
  const store = (backend as unknown as { store: LocalStore }).store;
  return {
    storageDir,
    outputLimits,
    providerRequests,
    compactionRequests,
    async editMemory(content: string) {
      await writeFile(join(memoryDir, "MEMORY.md"), content);
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qam",
          "Edit memory",
        ],
        { cwd: memoryDir },
      );
    },
    async send(content: string) {
      const stream = await backend.createConversationMessageStream(
        conversation.id,
        {
          agent_id: agent.id,
          messages: [{ role: "user", content }],
          client_tools: clientTools,
        } as never,
      );
      let reason: string | undefined;
      for await (const chunk of stream) {
        if (chunk.message_type === "stop_reason") reason = chunk.stop_reason;
      }
      return reason;
    },
    async returnResults(results: Record<string, string>) {
      await drain(
        await backend.createConversationMessageStream(conversation.id, {
          agent_id: agent.id,
          messages: [
            {
              type: "approval",
              approvals: Object.entries(results).map(
                ([toolCallId, toolReturn]) => ({
                  type: "tool",
                  tool_call_id: toolCallId,
                  status: "success",
                  tool_return: toolReturn,
                }),
              ),
            },
          ],
          client_tools: clientTools,
        } as never),
      );
    },
    storedShape() {
      return store.listLocalMessages(conversation.id, agent.id).map(label);
    },
  };
}

describe("local compaction before a model request", () => {
  test("compacts before a one-token clamp and discards a truncated summary", async () => {
    await withBackend(
      { mode: "all", contextWindow: 8192, replies: [{ text: "Done." }] },
      async (harness) => {
        expect(await harness.send("x".repeat(15_000))).toBe("end_turn");
        expect(harness.outputLimits[0]).toBeGreaterThan(1);
        expect(requestText(harness.providerRequests[0])).toContain(
          "Summary 2.",
        );
        expect(harness.storedShape()).toEqual(["summary", "assistant"]);
      },
    );
  });

  test("recovers on the next request when a length cutoff reports much more usage than stored text", async () => {
    await withBackend(
      {
        mode: "all",
        contextWindow: 32_768,
        replies: [
          {
            text: "Partial",
            reason: "length",
            usage: { input: 28_671, output: 1 },
          },
          { text: "Done." },
        ],
      },
      async (harness) => {
        expect(await harness.send(REQUEST)).toBe("max_tokens_exceeded");
        expect(await harness.send("Continue.")).toBe("end_turn");
        expect(harness.outputLimits[1]).toBeGreaterThan(1);
        expect(requestText(harness.compactionRequests[0])).toContain(
          "Continue.",
        );
        expect(harness.storedShape()).toEqual(["summary", "assistant"]);
      },
    );
  });

  test("retries a length cutoff once before emitting any output", async () => {
    const cutoff = {
      text: "",
      reason: "length" as const,
      usage: { input: 28_671, output: 1 },
    };
    await withBackend(
      {
        mode: "all",
        contextWindow: 32_768,
        replies: [cutoff, { text: "Done." }],
      },
      async (harness) => {
        expect(await harness.send(REQUEST)).toBe("end_turn");
        expect(harness.storedShape()).toEqual(["summary", "assistant"]);
      },
    );
  });

  test("falls back to full compaction when the retained tail would still leave one output token", async () => {
    await withBackend(
      {
        mode: "sliding_window",
        contextWindow: 8192,
        replies: [{ text: "One." }, { text: "Two." }, { text: "Done." }],
      },
      async (harness) => {
        await harness.send(REQUEST);
        await harness.send("Second");
        expect(await harness.send("x".repeat(15_000))).toBe("end_turn");
        expect(harness.outputLimits[2]).toBeGreaterThan(1);
      },
    );
  });

  test("waits for the tool results before compacting", async () => {
    await withBackend(
      {
        mode: "all",
        replies: [
          { calls: [call("call-1")], usage: OVER_THRESHOLD },
          { text: "Done." },
        ],
      },
      async (harness) => {
        await harness.send(REQUEST);

        expect(harness.compactionRequests).toHaveLength(0);
        expect(harness.storedShape()).toEqual(["user", "assistant:call-1"]);

        await harness.returnResults({ "call-1": "short output" });
        expect(harness.compactionRequests).toHaveLength(1);
        const transcript = requestText(harness.compactionRequests[0]);
        expect(transcript).toContain("Please inspect the logs.");
        expect(transcript).toContain("short output");
        expect(shape(harness.providerRequests[1])).toEqual(["user"]);
        expect(requestText(harness.providerRequests[1])).toContain(
          "Summary 1.",
        );
        expect(harness.storedShape()).toEqual(["summary", "assistant"]);
      },
    );
  });

  test("a reply that ends the turn over the threshold compacts with the next message", async () => {
    await withBackend(
      {
        mode: "self_compact_all",
        replies: [
          { text: "All done.", usage: OVER_THRESHOLD },
          { text: "Checked." },
        ],
      },
      async (harness) => {
        await harness.send(REQUEST);

        expect(harness.compactionRequests).toHaveLength(0);
        expect(harness.storedShape()).toEqual(["user", "assistant"]);

        await harness.send("Now check the tests.");
        expect(harness.compactionRequests).toHaveLength(1);
        const [compaction] = harness.compactionRequests;
        const [first] = harness.providerRequests;
        const firstMessages = first?.messages ?? [];
        expect(compaction?.messages.slice(0, firstMessages.length)).toEqual(
          firstMessages,
        );
        expect(shape(compaction)).toEqual([
          ...shape(first),
          "assistant",
          "user",
        ]);
        expect(compaction?.messages.at(-1)).toMatchObject({
          content: [
            { type: "text", text: "Now check the tests." },
            { type: "text", text: "Summarize the conversation now." },
          ],
        });
        expect(shape(harness.providerRequests[1])).toEqual(["user"]);
        expect(requestText(harness.providerRequests[1])).toContain(
          "Summary 1.",
        );
        expect(harness.storedShape()).toEqual(["summary", "assistant"]);
      },
    );
  });
});
