import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Letta from "@letta-ai/letta-client";
import { createCloudFixture } from "@/test-utils/cloud-fixture-retry";

const API_REQUEST_TIMEOUT_MS = 15_000;
const INFERENCE_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 10_000;

async function verifyCloudModelCli(verifyInference: boolean) {
  const client = new Letta({
    apiKey: process.env.LETTA_API_KEY,
    baseURL: process.env.LETTA_BASE_URL || "https://api.letta.com",
    timeout: API_REQUEST_TIMEOUT_MS,
  });
  const home = await mkdtemp(join(tmpdir(), "letta-cloud-set-model-"));
  const model = "openai/gpt-5.6-luna";
  const agent = await createCloudFixture(() =>
    client.agents.create({
      name: "CLI set-model integration",
      agent_type: "letta_v1_agent",
      model: "anthropic/claude-sonnet-4-6",
      system: "Reply concisely. Do not call tools.",
      include_base_tools: false,
      include_base_tool_rules: false,
      initial_message_sequence: [],
    }),
  );
  let conversationId: string | undefined;
  try {
    const conversation = await createCloudFixture(() =>
      client.conversations.create({
        agent_id: agent.id,
      }),
    );
    conversationId = conversation.id;
    async function cli(args: string[]) {
      const child = Bun.spawn(
        [
          process.execPath,
          "src/index.ts",
          "--backend",
          "cloud",
          "model",
          ...args,
        ],
        {
          cwd: resolve(import.meta.dir, "../.."),
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            AGENT_ID: agent.id,
            CONVERSATION_ID: conversationId,
            LETTA_DEBUG: "0",
            LETTA_REQUEST_TIMEOUT_MS: String(API_REQUEST_TIMEOUT_MS),
            LETTA_DISABLE_MODS: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    }

    const changed = await cli(["set", model, "--reasoning", "high"]);
    expect(changed.code, changed.stderr).toBe(0);
    expect(JSON.parse(changed.stdout)).toMatchObject({
      agent: { id: agent.id, model: "anthropic/claude-sonnet-4-6" },
      conversation: { id: conversationId, agent_id: agent.id, model },
      effective: { scope: "conversation", model },
    });
    const saved = await client.conversations.retrieve(conversationId);
    expect(saved.model).toBe(model);
    expect(saved.model_settings).toMatchObject({
      provider_type: "openai",
      reasoning: { reasoning_effort: "high" },
    });
    expect(
      JSON.parse(changed.stdout).conversation.context_window_limit,
    ).toBeGreaterThan(0);

    await createCloudFixture(() =>
      client.conversations.update(conversation.id, {
        context_window_limit: 64000,
        model_settings: {
          ...saved.model_settings,
          temperature: 0.23,
          max_output_tokens: 8192,
          parallel_tool_calls: false,
        },
      } as Parameters<typeof client.conversations.update>[1]),
    );
    const effortOnly = await cli(["set", "--reasoning", "low"]);
    expect(effortOnly.code, effortOnly.stderr).toBe(0);
    const preserved = JSON.parse(effortOnly.stdout).effective;
    expect(preserved.model).toBe(model);
    expect(preserved.context_window_limit).toBe(64000);
    expect(preserved.model_settings).toMatchObject({
      temperature: 0.23,
      max_output_tokens: 8192,
      parallel_tool_calls: false,
      reasoning: { reasoning_effort: "low" },
    });

    const changedDefault = await cli([
      "set",
      model,
      "--reasoning",
      "high",
      "--agent",
      agent.id,
    ]);
    expect(changedDefault.code, changedDefault.stderr).toBe(0);
    expect(await client.agents.retrieve(agent.id)).toMatchObject({
      model,
      model_settings: {
        provider_type: "openai",
        reasoning: { reasoning_effort: "high" },
      },
    });
    const invalid = await cli(["set", "unknown-provider/does-not-exist"]);
    expect(invalid.code).toBe(1);
    expect((await client.conversations.retrieve(conversationId)).model).toBe(
      model,
    );

    const zai = await cli(["set", "zai/glm-5.3", "--reasoning", "low"]);
    expect(zai.code, zai.stderr).toBe(0);
    expect(
      (await client.conversations.retrieve(conversationId)).model_settings,
    ).toMatchObject({
      reasoning_effort: "low",
    });
    const restored = await cli(["set", model, "--reasoning", "high"]);
    expect(restored.code, restored.stderr).toBe(0);

    if (!verifyInference) return;

    const stream = await client.conversations.messages.create(
      conversationId,
      { messages: [{ role: "user", content: "Reply with exactly OK." }] },
      { timeout: INFERENCE_TIMEOUT_MS },
    );
    let stepId: string | undefined;
    let assistant = "";
    let totalTokens = 0;
    let stopReason: string | undefined;
    for await (const event of stream) {
      if (event.message_type === "error_message")
        throw new Error(event.message);
      if (event.message_type === "assistant_message") {
        assistant += event.content;
        stepId = event.step_id ?? stepId;
      }
      if (event.message_type === "usage_statistics")
        totalTokens += event.total_tokens ?? 0;
      if (event.message_type === "stop_reason") stopReason = event.stop_reason;
    }
    expect(assistant.trim()).toBe("OK");
    expect(totalTokens).toBeGreaterThan(0);
    expect(stopReason).toBe("end_turn");
    expect(stepId).toBeDefined();
    const step = await client.steps.retrieve(stepId as string);
    expect(step.model_handle).toBe(model);
  } finally {
    const cleanupOptions = { timeout: CLEANUP_TIMEOUT_MS, maxRetries: 0 };
    if (conversationId) {
      const id = conversationId;
      await createCloudFixture(() =>
        client.conversations.delete(id, cleanupOptions),
      ).catch(() => undefined);
    }
    await createCloudFixture(() =>
      client.agents.delete(agent.id, cleanupOptions),
    ).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}
test.skipIf(!process.env.LETTA_API_KEY)(
  "CLI model changes select the model used for Cloud inference",
  () => verifyCloudModelCli(true),
  180000,
);

test("local model list distinguishes each selectable reasoning effort", async () => {
  const home = await mkdtemp(join(tmpdir(), "letta-local-model-list-"));
  try {
    const rows: {
      handle: string;
      description: string;
      reasoning_effort: string | null;
      reasoning_levels: string[];
    }[] =
      await Bun.$`${process.execPath} src/index.ts --backend local model list`
        .cwd(resolve(import.meta.dir, "../.."))
        .env({
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          LETTA_CONFIG_DIR: join(home, "config"),
          LETTA_LOCAL_BACKEND_DIR: join(home, "backend"),
          LETTA_DISABLE_MODS: "1",
          OPENAI_API_KEY: "fixture",
        })
        .json();
    const model = rows.find((row) => row.reasoning_levels.length > 1);
    if (!model) throw new Error("No local reasoning variants found");
    const variants = rows.filter((row) => row.handle === model.handle);
    expect(variants.map((row) => row.reasoning_effort)).toEqual(
      model.reasoning_levels,
    );
    expect(new Set(variants.map((row) => row.description)).size).toBe(
      variants.length,
    );
    expect(
      rows.find((row) => row.reasoning_levels.length <= 1)?.reasoning_effort,
    ).toBeNull();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
