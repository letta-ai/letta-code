import { describe, expect, test } from "bun:test";
import type { SubagentSpawner } from "./types.ts";
import { executeWorkflow } from "./workflow-engine.ts";

const META = `export const meta = { name: 'budget', description: 'budget test' }\n`;

function pricedSpawner(
  costUsd: number,
  spawned: string[] = [],
): SubagentSpawner {
  return async (request, _signal, hooks) => {
    spawned.push(request.prompt);
    hooks?.onUsage?.(100, costUsd);
    return { value: request.prompt, failed: false, totalTokens: 100, costUsd };
  };
}

describe("executeWorkflow cost budget", () => {
  test("reports total cost and does not double-count live and final usage", async () => {
    const run = await executeWorkflow(
      async (request, _signal, hooks) => {
        hooks?.onUsage?.(50, 0.1);
        hooks?.onUsage?.(100, 0.2);
        return { value: request.prompt, failed: false, costUsd: 0.2 };
      },
      { script: `${META}await agent('a'); return await agent('b')` },
    );
    expect(run.totalCostUsd).toBeCloseTo(0.4);
  });

  test("stops the run once spend reaches the budget", async () => {
    const spawned: string[] = [];
    const run = executeWorkflow(pricedSpawner(0.1, spawned), {
      script: `${META}for (const p of ['a', 'b', 'c', 'd']) await agent(p)`,
      maxCostUsd: 0.25,
    });
    await expect(run).rejects.toMatchObject({
      code: "budget_exceeded",
      message: expect.stringContaining("$0.3000 spent of $0.2500"),
    });
    expect(spawned).toEqual(["a", "b", "c"]);
  });

  test("a caught budget stop preserves partial results and blocks new calls", async () => {
    const spawned: string[] = [];
    const run = await executeWorkflow(pricedSpawner(1, spawned), {
      script: `${META}
const results = []
try {
  for (const p of ['a', 'b', 'c']) results.push(await agent(p))
} catch (err) {
  if (err.code !== "budget_exceeded") throw err
  const late = await Promise.allSettled([agent("late"), decide({}, {})])
  return { results, remaining: budget.remaining, codes: late.map(x => x.reason.code) }
}`,
      maxCostUsd: 2,
    });
    expect(run.result).toEqual({
      results: ["a"],
      remaining: 0,
      codes: ["budget_exceeded", "budget_exceeded"],
    });
    expect(run.totalCostUsd).toBe(2);
    expect(spawned).toEqual(["a", "b"]);
  });

  test.each([
    "try { await agent('a') } catch (err) { throw err }",
    "agent('a'); return 'unobserved'",
    "agent('a'); await args.finished; return 'unobserved'",
  ])("a budget stop still fails without recovery: %s", async (script) => {
    const finished = Promise.withResolvers<void>();
    await expect(
      executeWorkflow(pricedSpawner(1), {
        script: META + script,
        maxCostUsd: 1,
        args: { finished: finished.promise },
        onProgress(event) {
          if (event.kind === "agent" && event.status === "done")
            finished.resolve();
        },
      }),
    ).rejects.toMatchObject({
      code: "budget_exceeded",
      message: expect.stringContaining("$1.00 spent of $1.00"),
    });
  });

  test("signals a budget stop separately from cancellation and counts final spend", async () => {
    let slowSawHardAbort = false;
    const run = executeWorkflow(
      async (request, signal, hooks) => {
        if (request.prompt === "expensive") {
          hooks?.onUsage?.(1_000, 1.5);
          return { value: "x", failed: false, costUsd: 1.5 };
        }
        await new Promise<void>((resolve) =>
          hooks?.budgetSignal?.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        slowSawHardAbort = signal.aborted;
        return {
          value: "finished",
          failed: false,
          costUsd: 0.05,
        };
      },
      {
        script: `${META}return await parallel([() => agent('slow'), () => agent('expensive')])`,
        maxCostUsd: 1,
      },
    );
    await expect(run).rejects.toMatchObject({
      code: "budget_exceeded",
      message: expect.stringContaining("$1.55 spent of $1.00"),
    });
    expect(slowSawHardAbort).toBe(false);
  });

  test("stops when a budgeted run sees usage without a cost estimate", async () => {
    const unpriced: SubagentSpawner = async (_request, _signal, hooks) => {
      hooks?.onUsage?.(100, null);
      return { value: "ok", failed: false, costUsd: null };
    };
    await expect(
      executeWorkflow(unpriced, {
        script: `${META}return await agent('a')`,
        maxCostUsd: 5,
      }),
    ).rejects.toMatchObject({
      code: "cost_unavailable",
      message: expect.stringContaining('agent "a"'),
    });

    const unbudgeted = await executeWorkflow(unpriced, {
      script: `${META}return await agent('a')`,
    });
    expect(unbudgeted.result).toBe("ok");
    expect(unbudgeted.totalCostUsd).toBeNull();
  });

  test("budget.spent is null once any usage was unpriced", async () => {
    let calls = 0;
    const run = await executeWorkflow(
      async (_request, _signal, hooks) => {
        const costUsd = calls++ === 0 ? 0.25 : null;
        hooks?.onUsage?.(100, costUsd);
        return { value: "ok", failed: false, costUsd };
      },
      {
        script: `${META}await agent('a')
const before = budget.spent
await agent('b')
return [before, budget.spent, budget.remaining]`,
      },
    );
    expect(run.result).toEqual([0.25, null, null]);
    expect(run.totalCostUsd).toBeNull();
  });
});
