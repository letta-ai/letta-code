import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSdkSpawner } from "./sdk-spawner.ts";
import type {
  SdkClient,
  SubagentOutcome,
  SubagentRequest,
  SubagentSpawner,
  WorkflowProgressEvent,
} from "./types.ts";
import { executeWorkflow } from "./workflow-engine.ts";

const META = `export const meta = { name: 'test', description: 'engine test' }\n`;

function echoSpawner(): SubagentSpawner {
  return async (request) => ({
    value: `echo:${request.prompt}`,
    failed: false,
  });
}

describe("executeWorkflow", () => {
  test.each([false, true])(
    "drains workers and rejects new work after a budget trip (run-wide=%s)",
    async (runWide) => {
      const dir = mkdtempSync(join(tmpdir(), "workflow-budget-"));
      const journalPath = join(dir, "journal.jsonl");
      const controller = new AbortController();
      const trip = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const observed = Promise.withResolvers<void>();
      const queries: string[] = [];
      const interrupts: string[] = [];
      const client: SdkClient = {
        query({ prompt }) {
          queries.push(prompt);
          let interrupted = false;
          return {
            conversationId: `conv-${prompt}`,
            async *[Symbol.asyncIterator]() {
              yield { type: "loop_status", status: "WAITING_FOR_API_RESPONSE" };
              if (prompt === "cap") {
                await started.promise;
              } else {
                if (prompt === "tool") started.resolve();
                await release.promise;
              }
              if (prompt === "sibling") {
                yield {
                  type: "tool_call",
                  toolName: "StructuredOutput",
                  toolCallId: "output",
                  toolInput: { ok: true },
                };
              }
              if (prompt === "tool") {
                yield {
                  type: "tool_call",
                  toolName: "Read",
                  toolCallId: "read",
                };
              }
              yield {
                type: "stream_event",
                event: {
                  message_type: "usage_statistics",
                  total_tokens: 100,
                  prompt_tokens: prompt === "cap" ? 100_000 : 50_000,
                  completion_tokens: 0,
                },
              };
              if (prompt === "tool" && !interrupted)
                queries.push("another model step");
              yield {
                type: "result",
                success: !interrupted,
                result: prompt,
                ...(prompt === "sibling"
                  ? { structuredOutput: { ok: true } }
                  : {}),
              };
            },
            async interrupt() {
              interrupted = true;
              interrupts.push(prompt);
            },
            close() {},
          };
        },
      };
      const run = executeWorkflow(
        createSdkSpawner(client, {
          parentAgentId: "agent-parent",
          model: "anthropic/claude-sonnet-4-5",
          stopDrainMs: 1,
        }),
        {
          script: `${META}
const workers = [agent('cap'), agent('sibling', { schema: { type: 'object' } }), agent('tool')]
await args.trip
const outcomes = await Promise.allSettled([agent('late'), decide({}, {})])
log(...outcomes.map(outcome => outcome.reason?.code))
await Promise.allSettled(workers)`,
          args: { trip: trip.promise },
          journalPath,
          ...(runWide ? { signal: controller.signal } : { maxCostUsd: 0.3 }),
          onProgress(event) {
            if (
              event.kind === "agent" &&
              event.label === "cap" &&
              event.totalTokens === 100
            ) {
              if (runWide)
                controller.abort(
                  Object.assign(new Error("Run budget exceeded."), {
                    code: "budget_exceeded",
                  }),
                );
              trip.resolve();
            }
            if (
              event.kind === "log" &&
              event.message === "budget_exceeded budget_exceeded"
            )
              observed.resolve();
          },
        },
      );
      void run.catch(() => {});
      try {
        await Promise.race([observed.promise, run]);
        await Bun.sleep(10);
        expect(interrupts).toEqual([]);
        release.resolve();
        await expect(run).rejects.toMatchObject({
          code: "budget_exceeded",
          message: expect.stringContaining(
            runWide ? "Run budget exceeded." : "$0.6000 spent of $0.3000",
          ),
        });
        const entries = readFileSync(journalPath, "utf8")
          .trim()
          .split("\n")
          .map((line): { prompt?: string; outcome?: SubagentOutcome } =>
            JSON.parse(line),
          );
        const outcomes = Object.fromEntries(
          entries
            .filter((entry) => entry.outcome)
            .map((entry) => [entry.prompt, entry.outcome]),
        );
        expect(outcomes).toMatchObject({
          cap: { failed: false, value: "cap", totalTokens: 100, costUsd: 0.3 },
          sibling: {
            failed: false,
            value: { ok: true },
            totalTokens: 100,
            costUsd: 0.15,
          },
          tool: { failed: true, value: null, totalTokens: 100, costUsd: 0.15 },
        });
        expect(queries).toEqual(["cap", "sibling", "tool"]);
        expect(interrupts).toEqual(["tool"]);
      } finally {
        release.resolve();
        await run.catch(() => {});
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("runs the script body with hooks and returns its value", async () => {
    const seen: SubagentRequest[] = [];
    const events: WorkflowProgressEvent[] = [];
    const run = await executeWorkflow(
      async (request) => {
        seen.push(request);
        return { value: `echo:${request.prompt}`, failed: false };
      },
      {
        script: `${META}
phase('Work')
log('hello ' + args.who)
const a = await agent('one', { label: 'first', json: false })
const b = await agent('two', { phase: 'Other' })
return [a, b]`,
        args: { who: "world" },
        onProgress: (event) => events.push(event),
      },
    );
    expect(run.result).toEqual(["echo:one", "echo:two"]);
    expect(run.agentsSpawned).toBe(2);
    expect(run.meta.name).toBe("test");
    expect(seen.map((r) => r.callIndex)).toEqual([0, 1]);
    expect(seen[0]?.options).toEqual({ label: "first", json: false });
    expect(events).toContainEqual({ kind: "phase", title: "Work" });
    expect(events).toContainEqual({ kind: "log", message: "hello world" });
    const agentEvents = events.filter((e) => e.kind === "agent");
    expect(agentEvents.map((e) => [e.label, e.phase, e.status])).toEqual([
      ["first", "Work", "queued"],
      ["first", "Work", "running"],
      ["first", "Work", "done"],
      ["two", "Other", "queued"],
      ["two", "Other", "running"],
      ["two", "Other", "done"],
    ]);
  });

  test("relays live usage as running events with cumulative tokens", async () => {
    const events: WorkflowProgressEvent[] = [];
    const spawner: SubagentSpawner = async (_request, _signal, hooks) => {
      hooks?.onUsage?.(500);
      hooks?.onUsage?.(1_200);
      return { value: "ok", failed: false, totalTokens: 1_200 };
    };
    await executeWorkflow(spawner, {
      script: `${META}phase('P'); await agent('x', { label: 'L' })`,
      onProgress: (event) => events.push(event),
    });
    const agentEvents = events.filter((e) => e.kind === "agent");
    expect(agentEvents.map((e) => [e.status, e.totalTokens])).toEqual([
      ["queued", undefined],
      ["running", undefined],
      ["running", 500],
      ["running", 1_200],
      ["done", 1_200],
    ]);
    expect(agentEvents.every((e) => e.label === "L" && e.phase === "P")).toBe(
      true,
    );
  });

  test("a failed subagent rejects with its identity and reports the error", async () => {
    const events: WorkflowProgressEvent[] = [];
    const pending = executeWorkflow(
      async () => ({
        value: null,
        failed: true,
        error: "boom",
        conversationId: "conv-failed-worker",
      }),
      {
        script: `${META}return await agent('x', { label: 'reader' })`,
        onProgress: (event) => events.push(event),
      },
    );
    await expect(pending).rejects.toMatchObject({
      message: 'Workflow agent "reader" (conv-failed-worker) failed: boom',
      callIndex: 0,
      conversationId: "conv-failed-worker",
    });
    expect(events.at(-1)).toMatchObject({ status: "error", detail: "boom" });
  });

  test("pipeline has no barrier between stages", async () => {
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const spawner: SubagentSpawner = async (request) => {
      order.push(`start:${request.prompt}`);
      await new Promise<void>((resolve) => gates.set(request.prompt, resolve));
      order.push(`end:${request.prompt}`);
      return { value: request.prompt, failed: false };
    };
    const pending = executeWorkflow(spawner, {
      script: `${META}
return await pipeline(['a', 'b'],
  (item) => agent('s1:' + item),
  (prev, item, index) => agent('s2:' + prev + ':' + index))`,
    });
    await Bun.sleep(20);
    gates.get("s1:a")?.();
    await Bun.sleep(20);
    expect(order).toEqual([
      "start:s1:a",
      "start:s1:b",
      "end:s1:a",
      "start:s2:s1:a:0",
    ]);
    gates.get("s1:b")?.();
    await Bun.sleep(20);
    gates.get("s2:s1:a:0")?.();
    gates.get("s2:s1:b:1")?.();
    const run = await pending;
    expect(run.result).toEqual(["s2:s1:a:0", "s2:s1:b:1"]);
  });

  test.each([
    "return await pipeline([1, 2], n => { if (n === 2) throw new Error('no'); return n })",
    "return await parallel([() => agent('ok'), () => { throw new Error('no') }])",
  ])("helpers propagate callback errors: %s", async (script) => {
    await expect(
      executeWorkflow(echoSpawner(), { script: META + script }),
    ).rejects.toThrow("no");
  });

  test.each([
    "return await parallel([() => agent('bad'), () => agent('good')])",
    "return await pipeline(['bad', 'good'], x => agent(x), x => agent('next:' + x))",
  ])(
    "helpers report worker failure after siblings finish: %s",
    async (script) => {
      const seen: string[] = [];
      const pending = executeWorkflow(
        async (request) => {
          if (request.prompt === "bad") {
            return { value: null, failed: true, error: "worker failed" };
          }
          await Bun.sleep(5);
          seen.push(request.prompt);
          return { value: request.prompt, failed: false };
        },
        { script: META + script, maxConcurrent: 1 },
      );
      await expect(pending).rejects.toThrow("worker failed");
      expect(seen).toContain("good");
      if (script.includes("pipeline")) expect(seen).toContain("next:good");
      expect(seen).not.toContain("next:null");
    },
  );

  test("explicit catches allow best-effort work and preserve successful nulls", async () => {
    const run = await executeWorkflow(
      async (request) => ({
        value: null,
        failed: request.prompt === "bad",
        error: request.prompt === "bad" ? "boom" : undefined,
      }),
      {
        script: `${META}
return await parallel(['bad', 'empty'].map(prompt => async () => {
  try { return { value: await agent(prompt) } }
  catch (error) { return { error: error.message } }
}))`,
      },
    );
    expect(run.result).toEqual([
      { error: 'Workflow agent "bad" failed: boom' },
      { value: null },
    ]);
  });

  test("caps concurrency and total agents", async () => {
    let running = 0;
    let peak = 0;
    const spawner: SubagentSpawner = async (request) => {
      running++;
      peak = Math.max(peak, running);
      await Bun.sleep(5);
      running--;
      return { value: request.prompt, failed: false };
    };
    const run = await executeWorkflow(spawner, {
      script: `${META}
const done = await parallel(Array.from({length: 6}, (_, i) => () => agent('p' + i)))
let capped = null
try { await agent('too many') } catch (e) { capped = e.message }
return { done: done.length, capped }`,
      maxConcurrent: 2,
      maxTotalAgents: 6,
    });
    expect(peak).toBe(2);
    expect(run.result).toEqual({
      done: 6,
      capped: "Lifetime agent cap of 6 reached.",
    });
  });

  test("caps decisions independently without calling the provider", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const errors = []
for (let i = 0; i < 3; i++) {
  try { await decide(null, {}) } catch (e) { errors.push(e.message) }
}
return errors`,
      maxTotalDecisions: 2,
    });
    expect(run.result).toEqual([
      "decide() state must be a string, object, or array.",
      "decide() state must be a string, object, or array.",
      "Lifetime decision cap of 2 reached.",
    ]);
    expect(run.totalTokens).toBe(0);
  });

  test("tools.mcp__*() calls the agent's MCP tools and journals each call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-mcp-"));
    const journalPath = join(dir, "journal.jsonl");
    const calls: Array<[string, Record<string, unknown>]> = [];
    try {
      const run = await executeWorkflow(echoSpawner(), {
        script: `${META}
const structured = await tools.mcp__db__query({ sql: 'select 1' })
const json = await tools.mcp__db__json()
const text = await tools.mcp__db__text()
let failed = null
try { await tools.mcp__db__broken() } catch (e) { failed = e.message }
const invalid = typeof tools.Bash
return { structured, json, text, failed, invalid }`,
        journalPath,
        callTool: async (toolName, args) => {
          calls.push([toolName, args]);
          if (toolName === "mcp__db__query")
            return { content: [], structuredContent: { rows: [1] } };
          if (toolName === "mcp__db__json")
            return { content: [{ type: "text", text: '{"n":2}' }] };
          if (toolName === "mcp__db__broken")
            return {
              content: [{ type: "text", text: "denied" }],
              isError: true,
            };
          return { content: [{ type: "text", text: "plain" }] };
        },
      });
      expect(run.result).toEqual({
        structured: { rows: [1] },
        json: { n: 2 },
        text: "plain",
        failed: "mcp__db__broken failed: denied",
        invalid: "undefined",
      });
      expect(calls[0]).toEqual(["mcp__db__query", { sql: "select 1" }]);
      expect(calls[1]).toEqual(["mcp__db__json", {}]);
      const journal = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        journal.map((entry) => [entry.kind, entry.toolName, entry.isError]),
      ).toEqual([
        ["tool_call", "mcp__db__query", false],
        ["tool_call", "mcp__db__json", false],
        ["tool_call", "mcp__db__text", false],
        ["tool_call", "mcp__db__broken", true],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built-in tools, listTools(), and describeTool() share the tools scope", async () => {
    const calls: string[] = [];
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const listed = (await listTools()).map((t) => t.name)
const read = await tools.Read({ file_path: '/x' })
const schema = await describeTool('Read')
const missing = await describeTool('Nope')
let failed = null
try { await tools.Bash({ command: 'false' }) } catch (e) { failed = e.message }
return { listed, read, schema, missing, failed, unregistered: typeof tools.Edit }`,
      builtinToolNames: ["Read", "Bash"],
      listTools: async () => [
        { name: "Read", description: "read", inputSchema: { type: "object" } },
        { name: "Bash", description: "bash", inputSchema: { type: "object" } },
        { name: "mcp__db__query", description: "q", inputSchema: {} },
      ],
      callTool: async (toolName) => {
        calls.push(toolName);
        if (toolName === "Bash")
          return { content: [{ type: "text", text: "exit 1" }], isError: true };
        return { content: [{ type: "text", text: '{"looks":"like json"}' }] };
      },
    });
    expect(run.result).toEqual({
      listed: ["Read", "Bash", "mcp__db__query"],
      read: '{"looks":"like json"}',
      schema: {
        name: "Read",
        description: "read",
        inputSchema: { type: "object" },
      },
      missing: undefined,
      failed: "Bash failed: exit 1",
      unregistered: "undefined",
    });
    expect(calls).toEqual(["Read", "Bash"]);
  });

  test.each([
    "return await parallel([() => tools.mcp__db__broken()])",
    "return await pipeline([1], () => tools.mcp__db__broken())",
  ])("helpers propagate direct MCP failures: %s", async (script) => {
    await expect(
      executeWorkflow(echoSpawner(), {
        script: META + script,
        callTool: async () => ({
          content: [{ type: "text", text: "denied" }],
          isError: true,
        }),
      }),
    ).rejects.toThrow("mcp__db__broken failed: denied");
  });

  test("validates hook arguments", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const errors = []
for (const call of [
  () => agent(''),
  () => agent('x', 'opts'),
  () => agent('x', {maxToolCalls: 0}),
  () => agent('x', {maxToolCalls: 1.5}),
  () => agent('x', {maxToolCalls: Number.MAX_SAFE_INTEGER + 1}),
  () => parallel('nope'),
  () => pipeline('nope'),
  () => phase(''),
]) {
  try { await call() } catch (e) { errors.push(e.message) }
}
return errors`,
    });
    expect(run.result).toEqual([
      "agent() requires a non-empty prompt string.",
      "agent() options must be an object.",
      "agent() maxToolCalls must be a positive safe integer.",
      "agent() maxToolCalls must be a positive safe integer.",
      "agent() maxToolCalls must be a positive safe integer.",
      "parallel() takes an array of zero-arg functions.",
      "pipeline() takes an array of items followed by stage functions.",
      "phase() requires a title string.",
    ]);
  });

  test("rejects TypeScript and missing meta with a clear parse error", async () => {
    await expect(
      executeWorkflow(echoSpawner(), {
        script: `${META}const x: number = 1\nreturn x`,
      }),
    ).rejects.toThrow(/plain JavaScript/);
    await expect(
      executeWorkflow(echoSpawner(), { script: "return 1" }),
    ).rejects.toThrow(/export const meta/);
  });

  test("appends each outcome to the journal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      await executeWorkflow(echoSpawner(), {
        script: `${META}await agent('one', { label: 'L' }); await agent('two')`,
        journalPath,
      });
      const lines = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines).toEqual([
        {
          callIndex: 0,
          label: "L",
          prompt: "one",
          outcome: { value: "echo:one", failed: false },
        },
        {
          callIndex: 1,
          label: "two",
          prompt: "two",
          outcome: { value: "echo:two", failed: false },
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("journals a continuation attempt with the same worker ID and raw result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-resume-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const seen: SubagentRequest[] = [];
      const run = await executeWorkflow(
        async (request, _signal, hooks) => {
          seen.push(request);
          hooks?.onStarted?.("conv-same-worker");
          return {
            value: request.prompt === "first" ? null : "raw reply",
            failed: request.prompt === "first",
            conversationId: "conv-same-worker",
          };
        },
        {
          script: `${META}
try { await agent('first') }
catch (error) { return await agent('continue', { conversationId: error.conversationId }) }`,
          journalPath,
        },
      );
      expect(run.result).toBe("raw reply");
      expect(seen.map((r) => r.options.conversationId)).toEqual([
        undefined,
        "conv-same-worker",
      ]);
      const entries = readFileSync(journalPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries).toHaveLength(4);
      expect(entries[0]).toMatchObject({
        kind: "agent_started",
        conversationId: "conv-same-worker",
      });
      expect(entries[1].outcome.conversationId).toBe("conv-same-worker");
      expect(entries[3]).toMatchObject({
        resumedConversationId: "conv-same-worker",
        outcome: { conversationId: "conv-same-worker", value: "raw reply" },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("abort rejects the run and interrupts in-flight subagents", async () => {
    const controller = new AbortController();
    let aborted = false;
    const spawner: SubagentSpawner = (_request, signal) =>
      new Promise<SubagentOutcome>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ value: null, failed: true, error: "interrupted" });
        });
      });
    const events: WorkflowProgressEvent[] = [];
    const pending = executeWorkflow(spawner, {
      script: `${META}await agent('slow'); log('after')`,
      signal: controller.signal,
      onProgress: (event) => events.push(event),
    });
    await Bun.sleep(10);
    controller.abort();
    await expect(pending).rejects.toThrow("Workflow aborted.");
    expect(aborted).toBe(true);
    await Bun.sleep(10);
    expect(events.some((e) => e.kind === "log")).toBe(false);
  });

  test("an interrupted subagent still reports its outcome and tokens", async () => {
    const controller = new AbortController();
    const spawner: SubagentSpawner = (_request, signal) =>
      new Promise<SubagentOutcome>((resolve) => {
        signal.addEventListener("abort", () =>
          resolve({
            value: null,
            failed: true,
            error: "interrupted",
            totalTokens: 4_200,
          }),
        );
      });
    const events: WorkflowProgressEvent[] = [];
    const dir = mkdtempSync(join(tmpdir(), "workflow-abort-journal-"));
    try {
      const journalPath = join(dir, "journal.jsonl");
      const pending = executeWorkflow(spawner, {
        script: `${META}await agent('slow')`,
        signal: controller.signal,
        journalPath,
        onProgress: (event) => events.push(event),
      });
      await Bun.sleep(10);
      controller.abort();
      await expect(pending).rejects.toThrow("Workflow aborted.");
      expect(events.at(-1)).toMatchObject({
        kind: "agent",
        status: "error",
        detail: "interrupted",
        totalTokens: 4_200,
      });
      const journal = readFileSync(journalPath, "utf8").trim().split("\n");
      expect(journal).toHaveLength(1);
      expect(JSON.parse(journal[0] ?? "{}").outcome.totalTokens).toBe(4_200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("waits for un-awaited agent() calls before settling", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spawner: SubagentSpawner = async (request) => {
      if (request.prompt === "slow") await gate;
      return { value: request.prompt, failed: false, totalTokens: 10 };
    };
    let settledResult: unknown = "unsettled";
    const pending = executeWorkflow(spawner, {
      script: `${META}agent('slow'); return 'done'`,
    }).then((run) => {
      settledResult = run;
      return run;
    });
    await Bun.sleep(20);
    expect(settledResult).toBe("unsettled");
    release();
    const run = await pending;
    expect(run).toMatchObject({
      result: "done",
      agentsSpawned: 1,
      totalTokens: 10,
    });
  });
});
