import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildModelSettings } from "@/agent/modify";
import {
  createSdkSpawner,
  parseJsonReply,
  type SdkSpawnerConfig,
} from "./sdk-spawner.ts";
import type {
  SdkClient,
  SdkQuery,
  SdkStreamMessage,
  SubagentRequest,
} from "./types.ts";

const CONFIG: SdkSpawnerConfig = {
  parentAgentId: "agent-parent",
  model: "openai/gpt-5.6-luna",
  resolveModel: (id) => (id === "sonnet" ? "anthropic/claude-sonnet-5" : null),
};

function usage(total: number, promptTokens?: number): SdkStreamMessage {
  return {
    type: "stream_event",
    event: {
      message_type: "usage_statistics",
      total_tokens: total,
      prompt_tokens: promptTokens,
      completion_tokens: 0,
    },
  };
}

function request(options: SubagentRequest["options"] = {}): SubagentRequest {
  return { prompt: "inspect the repository", options, callIndex: 0 };
}

function completedQuery(
  messages: SdkStreamMessage[],
  conversationId = "conv-worker",
): SdkQuery {
  return {
    conversationId,
    agentId: null,
    async *[Symbol.asyncIterator]() {
      yield* messages;
    },
    async interrupt() {},
    close() {},
  };
}

function fakeClient(messages: SdkStreamMessage[]): SdkClient & {
  calls: Array<{ prompt: string; options: Record<string, unknown> }>;
} {
  const calls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
  return {
    calls,
    query(params) {
      calls.push(params);
      return completedQuery(messages);
    },
  };
}

function partialToolInput(fragment: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fragment);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return { raw: fragment };
}

function streamedToolCall(
  id: string,
  name: string,
  argsJson: string,
  fragmentSize = 12,
): SdkStreamMessage[] {
  const fragments: string[] = [];
  for (let i = 0; i < argsJson.length; i += fragmentSize) {
    fragments.push(argsJson.slice(i, i + fragmentSize));
  }
  if (fragments.length === 0) fragments.push(argsJson);
  return fragments.map((fragment) => ({
    type: "tool_call",
    toolCallId: id,
    toolName: name,
    toolInput: partialToolInput(fragment),
    rawArguments: fragment,
  }));
}

function bashArgs(issue: number): string {
  return JSON.stringify({
    command: `gh issue view ${issue} --repo letta-ai/letta-code --json number,title,body`,
    description: `View issue ${issue}`,
  });
}

test("serializes an explicit thinking disable for Claude workers", () => {
  for (const model of [
    "anthropic/claude-sonnet-4-6",
    "bedrock/anthropic.claude-sonnet-4-6",
  ]) {
    expect(
      buildModelSettings(model, { reasoning_effort: "none" }),
    ).toHaveProperty("thinking", { type: "disabled" });
  }
});

describe("parseJsonReply", () => {
  test("accepts bare JSON and a fenced block, rejects prose", () => {
    expect(parseJsonReply(' {"a":1}\n')).toEqual({ a: 1 });
    expect(parseJsonReply('```json\n{"a":[1,2]}\n```')).toEqual({ a: [1, 2] });
    expect(parseJsonReply("```\n[1]\n```")).toEqual([1]);
    expect(() => parseJsonReply('Here: {"a":1}')).toThrow();
  });
});

describe("createSdkSpawner", () => {
  test("inherits parent write tools and honors workflow, per-call, and empty allowlists", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "done" },
    ]);
    const spawner = createSdkSpawner(client, {
      ...CONFIG,
      permissionMode: "acceptEdits",
      parentToolNames: ["Read", "Write", "Grep", "agent_x", "channel_x"],
      agentScopedToolNames: ["agent_x"],
    });
    for (const options of [
      {},
      { allowedTools: ["Read", "Grep"] },
      { allowedTools: [] },
    ]) {
      await spawner(request(options), new AbortController().signal);
    }
    expect(client.calls.map((call) => call.options.allowedTools)).toEqual([
      ["Read", "Write", "Grep"],
      ["Read", "Grep"],
      [],
    ]);
    expect(client.calls.map((call) => call.options.toolset)).toEqual([
      {
        base: "none",
        include: ["Read", "Write", "Grep"],
      },
      { base: "none", include: ["Read", "Grep"] },
      { base: "none", include: [] },
    ]);
    expect(
      client.calls.every(
        (call) => call.options.permissionMode === "acceptEdits",
      ),
    ).toBe(true);
  });

  test("passes parent settings to same-model workers and uses the Dream tool default", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "done" },
    ]);
    const spawner = createSdkSpawner(client, {
      ...CONFIG,
      parentModel: CONFIG.model,
      parentModelSettings: { max_output_tokens: 8192 },
      parentContextWindowLimit: 240_000,
      parentToolNames: ["Read", "Workflow"],
      defaultWorkerTools: ["Bash", "Read", "Write", "Edit"],
      resolveModel: (id) => id,
    });
    const signal = new AbortController().signal;
    await spawner(request(), signal);
    await spawner(request({ model: CONFIG.model }), signal);
    await spawner(
      request({ model: "anthropic/other", allowedTools: ["Read"] }),
      signal,
    );
    for (const call of client.calls.slice(0, 2)) {
      expect(call.options).toMatchObject({
        contextWindowLimit: 240_000,
        modelSettings: { max_output_tokens: 8192 },
        toolset: { base: "none", include: ["Bash", "Read", "Write", "Edit"] },
      });
    }
    expect(client.calls[2]?.options.contextWindowLimit).toBeUndefined();
    expect(client.calls[2]?.options.modelSettings).toBeUndefined();
    expect(client.calls[2]?.options.allowedTools).toEqual(["Read"]);
  });

  describe("worker effort", () => {
    let previousLockWorkerEffort: string | undefined;

    beforeEach(() => {
      previousLockWorkerEffort = process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
      delete process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
    });

    afterEach(() => {
      if (previousLockWorkerEffort === undefined) {
        delete process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT;
      } else {
        process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT =
          previousLockWorkerEffort;
      }
    });

    test("preserves parent model settings and context limit when locked by config", async () => {
      const client = fakeClient([
        { type: "result", success: true, result: "done" },
      ]);
      const model = "anthropic/claude-opus-5";
      const parentModelSettings = {
        provider_type: "anthropic",
        effort: "max",
        max_output_tokens: 8192,
      };
      const config = {
        ...CONFIG,
        model,
        parentModel: model,
        parentModelSettings,
        parentContextWindowLimit: 240_000,
      };
      const signal = new AbortController().signal;
      const locked = createSdkSpawner(client, {
        ...config,
        lockWorkerEffort: true,
      });
      const unlocked = createSdkSpawner(client, config);
      for (const effort of ["medium", "low", "high"]) {
        await locked(request({ effort }), signal);
        await unlocked(request({ effort }), signal);
        const [lockedCall, unlockedCall] = client.calls.slice(-2);
        expect(lockedCall?.options.modelSettings).toEqual(parentModelSettings);
        expect(lockedCall?.options.contextWindowLimit).toBe(240_000);
        expect(unlockedCall?.options.modelSettings).toEqual({
          ...parentModelSettings,
          effort,
          parallel_tool_calls: true,
          thinking: { type: "enabled" },
        });
        expect(unlockedCall?.options.contextWindowLimit).toBe(240_000);
      }
    });

    test("uses the selected model's settings when locked by the environment", async () => {
      process.env.LETTA_WORKFLOW_LOCK_WORKER_EFFORT = "1";
      const client = fakeClient([
        { type: "result", success: true, result: "done" },
      ]);
      const parentModelSettings = { thinkingLevel: "xhigh", max_tokens: 8192 };
      const spawner = createSdkSpawner(client, {
        ...CONFIG,
        localModelCatalog: true,
        parentModelSettings,
        parentContextWindowLimit: 240_000,
      });
      const signal = new AbortController().signal;
      await spawner(request({ effort: "high" }), signal);
      await spawner(request({ model: "sonnet", effort: "low" }), signal);
      expect(client.calls[0]?.options.modelSettings).toEqual(
        parentModelSettings,
      );
      expect(client.calls[0]?.options.contextWindowLimit).toBe(240_000);
      expect(client.calls[1]?.options.model).toBe("anthropic/claude-sonnet-5");
      expect(client.calls[1]?.options.modelSettings).toBeUndefined();
      expect(client.calls[1]?.options.contextWindowLimit).toBeUndefined();
    });
  });

  test("rejects an agent-scoped parent tool unavailable to workers", async () => {
    const client = fakeClient([]);
    const spawner = createSdkSpawner(client, {
      ...CONFIG,
      parentToolNames: ["Read", "agent_lookup"],
      agentScopedToolNames: ["agent_lookup"],
    });
    await expect(
      spawner(
        request({ allowedTools: ["agent_lookup"] }),
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      'Workflow worker tool "agent_lookup" is agent-scoped and is not available to workflow workers.',
    );
    expect(client.calls).toHaveLength(0);
  });

  test("worker model allowlist rejects an unlisted agent() model before SDK query", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "ok" },
    ]);
    const locked = createSdkSpawner(client, {
      ...CONFIG,
      allowedModels: [CONFIG.model],
    });
    await expect(
      locked(request({ model: "sonnet" }), new AbortController().signal),
    ).rejects.toThrow(
      'Worker model "sonnet (anthropic/claude-sonnet-5)" is not allowed. Allowed worker models: openai/gpt-5.6-luna.',
    );
    expect(client.calls).toHaveLength(0);
    await locked(request(), new AbortController().signal);
    await createSdkSpawner(client, {
      ...CONFIG,
      allowedModels: ["anthropic/claude-sonnet-5"],
    })(request({ model: "sonnet" }), new AbortController().signal);
    await createSdkSpawner(client, CONFIG)(
      request({ model: "sonnet" }),
      new AbortController().signal,
    );
    expect(client.calls.map((call) => call.options.model)).toEqual([
      "openai/gpt-5.6-luna",
      "anthropic/claude-sonnet-5",
      "anthropic/claude-sonnet-5",
    ]);
  });

  test("continuation is gated before SDK query on an unverified release", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "wrong" },
    ]);
    await expect(
      createSdkSpawner(client, CONFIG)(
        request({ conversationId: "conv-worker" }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("requires an Agent SDK release");
    expect(client.calls).toHaveLength(0);
  });

  test("continues only an authorized agent-free worker on its persisted model", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "continued" },
    ]);
    const lookup = async () => ({
      agent_id: null,
      parent_agent_id: "agent-parent",
      model: "anthropic/claude-sonnet-5",
    });
    const config = {
      ...CONFIG,
      supportsAgentFreeResume: true,
      retrieveConversation: lookup,
      latestRun: async () => ({
        id: "run-one",
        conversation_id: "conv-worker",
        status: "completed",
        completed_at: "now",
      }),
    };
    const outcome = await createSdkSpawner(client, config)(
      request({ conversationId: "conv-worker" }),
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({
      value: "continued",
      failed: false,
      conversationId: "conv-worker",
    });
    expect(client.calls[0]?.options).toMatchObject({
      conversationId: "conv-worker",
      model: "anthropic/claude-sonnet-5",
      parentAgentId: "agent-parent",
    });
    for (const conversation of [
      { agent_id: "agent-child", parent_agent_id: "agent-parent", model: "x" },
      { agent_id: null, parent_agent_id: "agent-other", model: "x" },
      { agent_id: null, parent_agent_id: "agent-parent", model: null },
    ]) {
      await expect(
        createSdkSpawner(client, {
          ...config,
          retrieveConversation: async () => conversation,
        })(
          request({ conversationId: "conv-worker" }),
          new AbortController().signal,
        ),
      ).rejects.toThrow();
    }
    expect(client.calls).toHaveLength(1);
  });

  test("fails closed on a nonterminal or unknown latest run", async () => {
    const client = fakeClient([
      { type: "result", success: true, result: "wrong" },
    ]);
    for (const status of ["RUN", "QUE", "UNKNOWN"]) {
      const spawner = createSdkSpawner(client, {
        ...CONFIG,
        supportsAgentFreeResume: true,
        retrieveConversation: async () => ({
          agent_id: null,
          parent_agent_id: "agent-parent",
          model: CONFIG.model,
        }),
        latestRun: async () => ({
          id: "run-one",
          conversation_id: "conv-worker",
          status,
          completed_at: null,
        }),
      });
      await expect(
        spawner(
          request({ conversationId: "conv-worker" }),
          new AbortController().signal,
        ),
      ).rejects.toThrow("Cannot confirm");
    }
    expect(client.calls).toHaveLength(0);
  });

  test("applies explicit per-turn schema and no-tools configuration on continuation", async () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    const client = fakeClient([
      { type: "result", success: true, structuredOutput: { ok: true } },
    ]);
    const spawner = createSdkSpawner(client, {
      ...CONFIG,
      supportsAgentFreeResume: true,
      retrieveConversation: async () => ({
        agent_id: null,
        parent_agent_id: "agent-parent",
        model: CONFIG.model,
      }),
      latestRun: async () => ({
        id: "run-one",
        conversation_id: "conv-worker",
        status: "failed",
        completed_at: "now",
      }),
    });
    const outcome = await spawner(
      request({ conversationId: "conv-worker", schema, allowedTools: [] }),
      new AbortController().signal,
    );
    expect(outcome.value).toEqual({ ok: true });
    expect(client.calls[0]?.options).toMatchObject({
      allowedTools: [],
      outputFormat: { type: "json_schema", schema },
    });
    expect(client.calls[0]?.options.system).not.toContain("single JSON value");
  });

  test("schema exhaustion records validation detail as a failed outcome", async () => {
    const client = fakeClient([
      {
        type: "result",
        success: false,
        errorCode: "structured_output_error",
        errorDetail: "missing required property findings",
      },
    ]);
    const result = await createSdkSpawner(client, CONFIG)(
      request({ schema: { type: "object", required: ["findings"] } }),
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      value: null,
      failed: true,
      error: "missing required property findings",
    });
  });

  test("sums usage_statistics stream events into totalTokens, even on an early stop", async () => {
    const done = await createSdkSpawner(
      fakeClient([
        usage(1_000),
        { type: "stream_event", event: { message_type: "reasoning" } },
        usage(2_500),
        { type: "result", success: true, result: "ok" },
      ]),
      CONFIG,
    )(request(), new AbortController().signal);
    expect(done).toMatchObject({ value: "ok", totalTokens: 3_500 });

    const repeated: SdkStreamMessage[] = [usage(700)];
    for (let i = 0; i < 3; i++) {
      repeated.push(
        {
          type: "tool_call",
          toolCallId: `c${i}`,
          toolName: "Read",
          toolInput: {},
        },
        { type: "tool_result", toolCallId: `c${i}` },
      );
    }
    const stopped = await createSdkSpawner(fakeClient(repeated), CONFIG)(
      request(),
      new AbortController().signal,
    );
    expect(stopped.failed).toBe(true);
    expect(stopped.totalTokens).toBe(700);
  });

  test("times out and honors abort while streaming", async () => {
    let closed = 0;
    const hanging = (): SdkClient => ({
      query: () => ({
        conversationId: "conv-hang",
        agentId: null,
        async *[Symbol.asyncIterator]() {
          await new Promise(() => {});
        },
        async interrupt() {},
        close() {
          closed++;
        },
      }),
    });
    const timedOut = await createSdkSpawner(hanging(), {
      ...CONFIG,
      stopDrainMs: 20,
    })(request({ timeoutMs: 20 }), new AbortController().signal);
    expect(timedOut.error).toContain("timed out after 20ms");
    expect(closed).toBeGreaterThan(0);

    const controller = new AbortController();
    const pending = createSdkSpawner(hanging(), { ...CONFIG, stopDrainMs: 20 })(
      request(),
      controller.signal,
    );
    controller.abort();
    expect((await pending).error).toBe("Workflow subagent interrupted");
  });

  test("does not treat a valid interior JSON delta as the complete arguments", async () => {
    const messages: SdkStreamMessage[] = [];
    for (let i = 0; i < 4; i++) {
      const id = `call_${i}`;
      const fragments = [`{"command":"run-${i}","options":`, "{}", "}"];
      for (const fragment of fragments) {
        messages.push({
          type: "tool_call",
          toolCallId: id,
          toolName: "Bash",
          toolInput: partialToolInput(fragment),
          rawArguments: fragment,
        });
      }
      messages.push({ type: "tool_result", toolCallId: id });
    }
    messages.push({ type: "result", success: true, result: "done" });

    const outcome = await createSdkSpawner(fakeClient(messages), CONFIG)(
      request(),
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ value: "done", failed: false });
  });

  test("still stops a subagent that repeats an identical streamed call", async () => {
    const messages: SdkStreamMessage[] = [];
    for (let i = 0; i < 3; i++) {
      const id = `call_${i}`;
      messages.push(...streamedToolCall(id, "Bash", bashArgs(4412)));
      messages.push({ type: "tool_result", toolCallId: id });
    }
    messages.push({ type: "result", success: true, result: "late" });

    const outcome = await createSdkSpawner(fakeClient(messages), CONFIG)(
      request(),
      new AbortController().signal,
    );
    expect(outcome.failed).toBe(true);
    expect(outcome.error).toContain("identical Bash call 3 times");
  });

  test("counts streamed fragments as one call for the tool-call budget", async () => {
    const messages: SdkStreamMessage[] = [];
    for (let i = 0; i < 30; i++) {
      const id = `call_${i}`;
      messages.push(...streamedToolCall(id, "Bash", bashArgs(4400 + i)));
      messages.push({ type: "tool_result", toolCallId: id });
    }
    messages.push({ type: "result", success: true, result: "done" });

    const outcome = await createSdkSpawner(fakeClient(messages), CONFIG)(
      request(),
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ value: "done", failed: false });
  });
});
