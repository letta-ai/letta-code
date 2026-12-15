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
const outcomes = await Promise.allSettled([agent('late'), decide({}, {}), tools.Read()])
log(...outcomes.map(outcome => outcome.reason?.code))
await Promise.all(workers)`,
          args: { trip: trip.promise },
          builtinToolNames: ["Read"],
          callTool: async () => ({ content: [] }),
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
              event.message ===
                "budget_exceeded budget_exceeded budget_exceeded"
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

  test("pipeline validates all stages before starting any work", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
const stage = x => agent(x)
const attempts = await Promise.allSettled([
  pipeline(["a"], [stage, stage]),
  pipeline(["b"], stage, null),
  pipeline([], false),
])
return attempts.map(({reason}) => [reason?.name, reason?.message])`,
    });
    expect(run.agentsSpawned).toBe(0);
    expect(run.result).toEqual([
      ["TypeError", expect.stringContaining("pipeline(items, stage1, stage2)")],
      ["TypeError", expect.stringContaining("stage 2")],
      ["TypeError", expect.stringContaining("stage 1")],
    ]);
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

  test.each(["Bash", "exec_command"])(
    "tools and sh can release a busy worker through %s within the tool cap",
    async (shell) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const run = await executeWorkflow(
        async () => {
          started.resolve();
          await release.promise;
          return { failed: false, value: "done" };
        },
        {
          script: `${META}
const worker = agent("wait")
await args.started
const command = await tools.Read()
const result = await sh(command)
const capped = await tools.Read().catch(e => e.message)
return [await worker, result, capped]`,
          args: { started: started.promise },
          maxConcurrent: 1,
          maxTotalToolCalls: 2,
          builtinToolNames: ["Read", shell],
          async callTool(name, args) {
            if (name === shell) release.resolve();
            const text =
              name === "Read"
                ? "release"
                : args[shell === "Bash" ? "command" : "cmd"];
            return { content: [{ type: "text", text }] };
          },
        },
      );
      expect(run.result).toEqual([
        "done",
        "release",
        "Lifetime tool call cap of 2 reached.",
      ]);
    },
  );

  test("a workflow without shell access cancels outstanding sleeps on exit", async () => {
    const run = await executeWorkflow(echoSpawner(), {
      script: `${META}
if (typeof sh !== "undefined") throw new Error("unexpected shell access")
return { pending: sleep(60_000).catch(error => error.name) }`,
    });
    const result = run.result as { pending: Promise<string> };
    expect(await result.pending).toBe("AbortError");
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
