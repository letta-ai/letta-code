import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { toPiHistoryMessages } from "./pi-messages";
import { LocalPiModelsRuntime } from "./pi-models-runtime";

function completion(chunks: unknown[]): Response {
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function chunk(delta: unknown, finishReason: string | null = null) {
  return {
    id: "completion-test",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

test("runtime preserves signature-only reasoning and separate indexes through local history replay", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "pi-reasoning-contract-"));
  try {
    const runtime = new LocalPiModelsRuntime({ storageDir });
    const model = runtime.getModel("openrouter", "deepseek/deepseek-v4-pro");
    if (!model) throw new Error("Missing OpenRouter model");
    const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
    const fetchImpl = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1
          ? completion([
              chunk({
                reasoning_details: [
                  { type: "reasoning.text", text: "first", index: 0 },
                  { type: "reasoning.text", signature: "S0", index: 0 },
                  { type: "reasoning.text", text: "second", index: 1 },
                  { type: "reasoning.text", signature: "S1", index: 1 },
                ],
              }),
              chunk({ content: "answer" }),
              chunk({}, "stop"),
            ])
          : completion([chunk({ content: "next" }), chunk({}, "stop")]);
      },
      { preconnect: fetch.preconnect },
    );
    const context: Context = {
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
    };
    const options = { apiKey: "test", maxRetries: 0, fetch: fetchImpl };
    const first = await runtime.streamSimple(model, context, options).result();
    expect(first.stopReason).toBe("stop");
    const replay = toPiHistoryMessages([
      JSON.parse(JSON.stringify({ ...first, id: "local-assistant" })),
    ]);
    const next = await runtime
      .streamSimple(
        model,
        {
          messages: [
            ...context.messages,
            ...replay,
            { role: "user", content: "continue", timestamp: 2 },
          ],
        },
        options,
      )
      .result();
    expect(next.stopReason).toBe("stop");
    expect(
      bodies[1]?.messages.find((message) => message.role === "assistant")
        ?.reasoning_details,
    ).toEqual([
      { type: "reasoning.text", text: "first", signature: "S0", index: 0 },
      { type: "reasoning.text", text: "second", signature: "S1", index: 1 },
    ]);
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
});

test("Groq runtime keeps optional tool arguments optional and preserves abort and HTTP failures", async () => {
  const storageDir = await mkdtemp(join(tmpdir(), "pi-groq-contract-"));
  try {
    const runtime = new LocalPiModelsRuntime({ storageDir });
    const model = runtime.getModel("groq", "openai/gpt-oss-120b");
    if (!model) throw new Error("Missing Groq model");
    let body: Record<string, unknown> | undefined;
    let calls = 0;
    let fail = false;
    const fetchImpl = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        calls++;
        body = JSON.parse(String(init?.body));
        if (fail) {
          return Response.json(
            {
              error: {
                message: "invalid tool arguments",
                type: "invalid_request_error",
              },
            },
            { status: 400 },
          );
        }
        return completion([chunk({ content: "ok" }), chunk({}, "stop")]);
      },
      { preconnect: fetch.preconnect },
    );
    const context: Context = {
      messages: [{ role: "user", content: "hello", timestamp: 1 }],
      tools: [
        {
          name: "lookup",
          description: "Lookup a record",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "number" },
            },
            required: ["query"],
          },
          constrainedSampling: { type: "json_schema", strict: "prefer" },
        },
      ],
    };
    const options = { apiKey: "test", maxRetries: 0, fetch: fetchImpl };
    expect(
      (await runtime.streamSimple(model, context, options).result()).stopReason,
    ).toBe("stop");
    expect(body?.tools).toEqual([
      expect.objectContaining({
        function: expect.objectContaining({
          parameters: expect.objectContaining({ required: ["query"] }),
        }),
      }),
    ]);
    expect(JSON.stringify(body?.tools)).not.toContain('"strict":true');
    fail = true;
    const failure = await runtime
      .streamSimple(model, context, options)
      .result();
    expect(failure.stopReason).toBe("error");
    expect(failure.errorMessage).toContain("invalid tool arguments");
    expect(calls).toBe(2);
    const controller = new AbortController();
    controller.abort();
    const aborted = await runtime
      .streamSimple(model, context, { ...options, signal: controller.signal })
      .result();
    expect(aborted.stopReason).toBe("aborted");
    expect(calls).toBe(2);
  } finally {
    await rm(storageDir, { recursive: true, force: true });
  }
});
