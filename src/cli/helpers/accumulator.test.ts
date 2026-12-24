import { expect, test } from "bun:test";
import type { LettaStreamingResponse } from "@letta-ai/letta-client/resources/agents/messages";
import { createBuffers, onChunk, toLines } from "./accumulator";

test("streaming commits the introduction once and keeps an open fence in one live row", () => {
  const buffers = createBuffers();
  buffers.tokenStreamingEnabled = true;
  const intro = "Example:\n\n";
  const code = ["```ts", "x += 1;\n".repeat(200)].join("\n");
  for (const content of [intro + code, "\n", "x"]) {
    onChunk(buffers, {
      message_type: "assistant_message",
      id: "msg-example",
      content,
    } as LettaStreamingResponse);
  }
  expect(toLines(buffers)).toMatchObject([
    { phase: "finished", text: intro },
    { phase: "streaming", text: `${code}\nx` },
  ]);
});
