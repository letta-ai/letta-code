import { expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "@/tools/impl/worktree-git";
import { executeWorkflow } from "@/tools/workflow/workflow-engine";
import { addWorkflowRunCost, runSpend } from "@/usage/run-budget";
import { createMultiHarnessSpawner, ReplSession } from "./multi-harness";

test("steer a mixed team, recover its sessions and enforce cumulative cost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "repl-team-"));
  const previous = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = dir;
  const started = Promise.withResolvers<void>();
  const open = () =>
    new ReplSession({
      sessionKey: "team",
      maxCostUsd: 1,
      spawner: createMultiHarnessSpawner({
        parentAgentId: "agent-parent",
        letta: async (_request, _signal, hooks) => {
          hooks?.onUsage?.(20, 0.25);
          return {
            value: "plan",
            conversationId: "conv-plan",
            failed: false,
            costUsd: 0.25,
          };
        },
        runner: async (
          { type, prompt, signal, onStarted, resumeSessionId, cwd },
          deps,
        ) => {
          if (prompt === "optimize") {
            onStarted?.("codex_thread:one");
            started.resolve();
            await new Promise<void>((resolve) =>
              signal?.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
            throw new Error("interrupted");
          }
          const runtimeSessionId = resumeSessionId ?? "new-session";
          return {
            agentId: type,
            runtimeSessionId,
            success: true,
            costUsd: 0.25,
            report: JSON.stringify({
              type,
              runtimeSessionId,
              cwd,
              gpu: deps?.env?.CUDA_VISIBLE_DEVICES,
            }),
          };
        },
      }),
    });
  const initialSpend = runSpend();
  try {
    const session = open();
    await session.ready;
    const worker = session.agent.start("optimize", {
      harness: "codex",
      label: "gpu",
      cwd: dir,
      env: { CUDA_VISIBLE_DEVICES: "3", PRIVATE_VALUE: "not-for-the-journal" },
    });
    await started.promise;
    await session.flush();
    const file = join(dir, "repl", "sessions", "team", "journal.jsonl");
    expect(await readFile(file, "utf8")).toContain("thread:one");
    expect(await worker.send("measure", { json: true })).toMatchObject({
      gpu: "3",
      runtimeSessionId: "thread:one",
      cwd: dir,
    });
    expect(worker.turns[0]?.status).toBe("interrupted");
    expect(await session.agent("plan")).toBe("plan");
    expect(
      await session.agent("review", { harness: "claude-code", json: true }),
    ).toMatchObject({ type: "claude-code" });
    expect(session.budget.remaining).toBe(0.25);
    await session.close();
    expect(await readFile(file, "utf8")).not.toContain("not-for-the-journal");
    await appendFile(file, '{"kind":');
    const restored = open();
    const run = await restored.runCell(
      `return agent.get('gpu').send('finish', {json:true})`,
    );
    expect(run.result).toMatchObject({
      type: "codex",
      runtimeSessionId: "thread:one",
      cwd: dir,
    });
    expect(restored.agent.list()).toHaveLength(3);
    expect((await restored.runCell("return budget")).result).toEqual({
      limit: 1,
      spent: 1,
      remaining: 0,
    });
    await expect(
      restored.runCell("return agent('extra')"),
    ).rejects.toMatchObject({ code: "budget_exceeded" });
    await expect(
      restored.runCell("return agent.get('gpu').send('extra')"),
    ).rejects.toMatchObject({ code: "budget_exceeded" });
    await restored.close(true);
    const reset = open();
    await reset.ready;
    expect(reset.agent.list()).toHaveLength(0);
    expect(reset.budget.spent).toBe(0);
    await reset.close();
  } finally {
    addWorkflowRunCost(initialSpend - runSpend());
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["opencode", "antigravity", "cursor"] as const)(
  "%s pauses, drains a queued send on resume, and fails closed on unpriced work",
  async (harness) => {
    const started = Promise.withResolvers<void>();
    const session = new ReplSession({
      spawner: createMultiHarnessSpawner({
        parentAgentId: "agent-parent",
        runner: async ({
          type,
          signal,
          onStarted,
          resumeSessionId,
          prompt,
        }) => {
          if (!resumeSessionId) {
            onStarted?.(`${type}_opaque@session`);
            started.resolve();
            await new Promise<void>((resolve) =>
              signal?.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
            throw new Error("paused");
          }
          return {
            agentId: type,
            runtimeSessionId: resumeSessionId,
            success: true,
            report: `${resumeSessionId}:${prompt}`,
          };
        },
      }),
    });
    await session.runCell(`worker = agent.start('begin', {harness: args})`, {
      args: harness,
      maxCostUsd: 1,
    });
    await started.promise;
    const worker = session.agent.get("w1");
    if (!worker) throw new Error("Missing worker");
    await worker.pause();
    const queued = worker.send("continue", { interrupt: false });
    expect(worker.info()).toMatchObject({ status: "paused", queued: 1 });
    expect(await worker.resume()).toBe("opaque@session:continue");
    expect(await queued).toBe("opaque@session:continue");
    await expect(worker.send("more")).rejects.toMatchObject({
      code: "cost_unavailable",
    });
    await session.close();
  },
);

test("Workflow resumes opaque external IDs, scrubs secrets and validates structured output", async () => {
  const spawner = createMultiHarnessSpawner({
    parentAgentId: "agent-parent",
    deps: {
      runPreflight: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      resolveSecretEnv: async () => ({ PRIVATE_VALUE: "worker-secret" }),
      runCodexTurn: async ({ resumeThreadId }, { env } = {}) => ({
        agentId: "worker",
        success: true,
        runtimeSessionId: resumeThreadId,
        report:
          "```json\n" +
          JSON.stringify({ id: resumeThreadId, token: env?.PRIVATE_VALUE }) +
          "\n```",
      }),
    },
  });
  const run = (options: unknown) =>
    executeWorkflow(spawner, {
      script: `export const meta = { name: 'review', description: 'review' };\nreturn agent('review', args);`,
      args: options,
    });
  const options = { harness: "codex", conversationId: "opaque:123" };
  const result = await run({
    ...options,
    schema: { type: "object", required: ["id"] },
  });
  expect(result.result).toEqual({
    id: "opaque:123",
    token: "PRIVATE_VALUE=<REDACTED>",
  });
  await expect(run({ ...options, schema: { type: "number" } })).rejects.toThrow(
    "schema",
  );
  await expect(run({ conversationId: options.conversationId })).rejects.toThrow(
    "conv-",
  );
});

test("temporary worktrees survive follow-ups and are removed on stop and reset", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "repl-checkout-"));
  const session = new ReplSession({
    spawner: createMultiHarnessSpawner({
      parentAgentId: "agent-parent",
      letta: async ({ options }) => ({
        value: options.cwd,
        conversationId: "conv-checkout",
        failed: false,
      }),
    }),
  });
  try {
    await runGit(["init"], cwd);
    await runGit(
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      cwd,
    );
    const worker = session.agent.start("edit", { cwd, worktree: true });
    const checkout = String(await worker.result());
    expect(checkout).not.toBe(cwd);
    expect((await stat(join(checkout, ".git"))).isFile()).toBe(true);
    expect(await worker.send("finish")).toBe(checkout);
    await worker.stop();
    await expect(stat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    const second = String(await session.agent("edit", { cwd, worktree: true }));
    await session.close(true);
    await expect(stat(second)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await session.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
