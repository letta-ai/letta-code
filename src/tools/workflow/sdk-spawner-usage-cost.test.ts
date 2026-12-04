import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JournalEntry } from "./journal";
import { createSdkSpawner } from "./sdk-spawner";
import type { SdkClient, SdkStreamMessage } from "./types";
import { executeWorkflow } from "./workflow-engine";

function fakeClient(messages: SdkStreamMessage[]): SdkClient {
  return {
    query: () => ({
      conversationId: "conv-worker",
      agentId: null,
      async *[Symbol.asyncIterator]() {
        yield* messages;
      },
      async interrupt() {},
      close() {},
    }),
  };
}

test("prices raw SDK usage before workflow consumers read it", async () => {
  const messages: SdkStreamMessage[] = [
    {
      type: "stream_event",
      event: {
        message_type: "usage_statistics",
        prompt_tokens: 1000,
        completion_tokens: 100,
        cost_usd: 99,
      },
    },
    { type: "result", success: true, result: "ok" },
  ];
  await createSdkSpawner(fakeClient(messages), {
    parentAgentId: "agent-parent",
    model: "anthropic/claude-sonnet-4-5",
  })(
    { prompt: "inspect", options: {}, callIndex: 0 },
    new AbortController().signal,
  );
  expect(messages[0]?.event?.api_cost_usd).toBeCloseTo(0.0045);
});

test("journals cumulative worker token buckets when pricing is unavailable", async () => {
  const spawner = createSdkSpawner(
    fakeClient([
      {
        type: "stream_event",
        event: {
          message_type: "usage_statistics",
          prompt_tokens: 1_000,
          completion_tokens: 100,
          cached_input_tokens: 400,
          cache_write_tokens: 200,
          cache_write_1h_tokens: 50,
          total_tokens: 1_100,
        },
      },
      {
        type: "stream_event",
        event: {
          message_type: "usage_statistics",
          prompt_tokens: 700,
          completion_tokens: 50,
          cached_input_tokens: 300,
          cache_write_tokens: 100,
          cache_write_1h_tokens: 25,
          total_tokens: 750,
        },
      },
      {
        type: "stream_event",
        event: {
          message_type: "usage_statistics",
          prompt_tokens: 200,
          completion_tokens: 10,
          total_tokens: 210,
        },
      },
      { type: "result", success: true, result: "ok" },
    ]),
    { parentAgentId: "agent-parent", model: "unknown/model" },
  );
  const dir = mkdtempSync(join(tmpdir(), "workflow-usage-"));
  const journalPath = join(dir, "journal.jsonl");
  try {
    await executeWorkflow(spawner, {
      script: `export const meta = { name: "test", description: "usage test" };
return await agent("inspect");`,
      journalPath,
    });
    const completed = readFileSync(journalPath, "utf8")
      .trim()
      .split("\n")
      .map((line): JournalEntry => JSON.parse(line))
      .find((entry) => "outcome" in entry);
    expect(completed?.outcome).toMatchObject({
      totalTokens: 2_060,
      costUsd: null,
      promptTokens: 1_900,
      completionTokens: 160,
      cachedInputTokens: 700,
      cacheWriteTokens: 300,
      cacheWrite1hTokens: 75,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
