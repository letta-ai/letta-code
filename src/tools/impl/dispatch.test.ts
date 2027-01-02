import { expect, spyOn, test } from "bun:test";
import Ajv from "ajv";
import {
  clearSubagentAbortHook,
  clearSubagentsByIds,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { getBackend } from "@/backend";
import { runWithRuntimeContext } from "@/runtime-context";
import AgentSchema from "@/tools/schemas/Agent.json";
import { buildHandoffSchema } from "@/tools/task-tool-assets";
import { stopDispatchScope } from "./dispatch-timeout";
import {
  appendToOutputFile,
  backgroundProcesses,
  backgroundTasks,
  clearBackgroundProcessCleanup,
  clearBackgroundTaskCleanup,
} from "./process_manager";
import { agent, handoff, parseHandoffArgs } from "./subagent-tools";
import { spawnBackgroundSubagentTask } from "./task";
import { recordTaskProgressText } from "./task-transcript";
import * as wakeModule from "./wake";

test("validates the local Agent and Handoff schema boundaries", () => {
  const ajv = new Ajv();
  const validateAgent = ajv.compile(AgentSchema);
  expect(validateAgent({ title: "Find a number" })).toBe(true);
  expect(validateAgent({ title: "x".repeat(101) })).toBe(false);
  for (const args of [
    { harness: "letta" },
    { computer: "cloud" },
    { cloud: {} },
    { mcp: { inherit: false } },
    { timeout_seconds: 120 },
    { description: "Find a number" },
    { prompt: "Find a number" },
    { missing_context: "Off-thread notes" },
    { start_fresh: true },
  ]) {
    expect(validateAgent({ title: "Find a number", ...args })).toBe(false);
  }

  const validateHandoff = ajv.compile(buildHandoffSchema({}));
  const assignment = {
    title: "Update docs",
    missing_context: "The release checklist is in the docs repository.",
    start_fresh: false,
  };
  expect(validateHandoff(assignment)).toBe(false);
  expect(validateHandoff({ title: assignment.title, harness: "codex" })).toBe(
    true,
  );
  expect(
    validateHandoff({ ...assignment, harness: "letta", computer: "local" }),
  ).toBe(true);
  expect(
    validateHandoff({ ...assignment, harness: "codex", skills: ["example"] }),
  ).toBe(true);
  expect(
    validateHandoff({ ...assignment, harness: "codex", skills: [7] }),
  ).toBe(false);
  expect(validateHandoff({ ...assignment, harness: "codex" })).toBe(true);
  expect(validateHandoff({ harness: "codex" })).toBe(false);
  for (const legacy of [{ task: "Update docs" }, { fork_context: true }]) {
    expect(
      validateHandoff({ ...assignment, harness: "codex", ...legacy }),
    ).toBe(false);
  }
});

test("Handoff sends each worker its title and only caps extra context for forks", async () => {
  const assignment = {
    title: "Update docs",
    harness: "codex",
    computer: "build-box",
  };
  const context = "x".repeat(1_000);
  const overLimit = `${context}🌍`;
  const long = "x".repeat(10_000);
  for (const fields of [
    { missing_context: context },
    { missing_context: context, start_fresh: false },
    {
      missing_context: context,
      task: long,
      start_fresh: false,
      fork_context: false,
    },
    { task: context, fork_context: true },
  ]) {
    expect(parseHandoffArgs({ ...assignment, ...fields })).toEqual({
      args: {
        harness: assignment.harness,
        computer: assignment.computer,
        description: assignment.title,
        prompt: `${assignment.title}\n\n${context}`,
        fork_context: true,
      },
    });
  }
  for (const fields of [
    { missing_context: long, start_fresh: true },
    { task: long, fork_context: false },
  ]) {
    expect(parseHandoffArgs({ ...assignment, ...fields })).toMatchObject({
      args: { fork_context: false, prompt: `${assignment.title}\n\n${long}` },
    });
  }
  expect(parseHandoffArgs(assignment)).toMatchObject({
    args: { fork_context: true, prompt: assignment.title },
  });
  for (const fields of [
    { start_fresh: true },
    { start_fresh: true, missing_context: "  " },
    { fork_context: false },
  ]) {
    expect(await handoff({ ...assignment, ...fields })).toMatchObject({
      status: "error",
      content: expect.stringContaining("missing_context"),
    });
  }
  for (const fields of [
    { missing_context: overLimit },
    { missing_context: overLimit, start_fresh: false },
    { task: overLimit },
    { task: overLimit, fork_context: true },
  ]) {
    const result = await handoff({ ...assignment, ...fields });
    expect(result.status).toBe("error");
    expect(result.content).toStartWith(
      "Error: missing_context is 1001 characters (limit: 1,000).",
    );
    expect(result.content).not.toContain("start_fresh");
  }
});

test("rejects cross-tool arguments at execution even with the legacy flag set", async () => {
  const flag = "LETTA_EXTERNAL_AGENT_HARNESS_ONLY";
  const before = process.env[flag];
  process.env[flag] = "1";
  try {
    const assignment = { title: "Search" };
    for (const args of [
      { computer: "cloud" },
      { harness: "codex" },
      { timeout_seconds: 120 },
      { prompt: "Search" },
    ]) {
      expect(await agent({ ...assignment, ...args })).toMatchObject({
        status: "error",
        content: expect.stringContaining("Unsupported Agent argument"),
      });
    }
    expect(await agent({ title: "x".repeat(101) })).toMatchObject({
      status: "error",
      content: expect.stringContaining("the limit is 100"),
    });
    expect(
      await handoff({ title: `  ${"x".repeat(101)}  `, harness: "codex" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("the limit is 100"),
    });
    expect(
      await agent({ ...assignment, task: "x".repeat(5_001) }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("the limit is 5000"),
    });
    expect(await agent({ ...assignment, fork_context: false })).toMatchObject({
      status: "error",
      content: expect.stringContaining("task is required"),
    });
    for (const field of [{ start_fresh: "false" }, { missing_context: 123 }]) {
      expect(
        await handoff({ ...assignment, harness: "codex", ...field }),
      ).toMatchObject({
        status: "error",
      });
    }
    expect(
      await handoff({ ...assignment, task: "Search", harness: "letta" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("Handoff requires an external harness"),
    });
    expect(
      await handoff({
        ...assignment,
        harness: "codex",
        subagent_type: "recall",
      }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("Unsupported Handoff argument"),
    });
  } finally {
    if (before === undefined) delete process.env[flag];
    else process.env[flag] = before;
  }
});

test.each(["codex", "letta"])(
  "Handoff rejects unknown skills and traversal for %s",
  async (harness) => {
    const args = {
      harness,
      title: "Use a skill",
      task: "Review the project.",
    };
    await runWithRuntimeContext(
      { agentId: "agent-test", skillSources: ["bundled"] },
      async () => {
        expect(
          await handoff({ ...args, skills: ["../image-generation"] }),
        ).toEqual({
          status: "error",
          content: "Error: Invalid skill name",
        });
        expect(await handoff({ ...args, skills: ["missing-guide"] })).toEqual({
          status: "error",
          content: 'Error: Skill "missing-guide" not found',
        });
      },
    );
  },
);

test("Dispatch aborts at its deadline and sends partial output once despite late success", async () => {
  const notifications: string[] = [];
  let aborted = false;
  let childAborted = false;
  const fullText = `Partial finding: ${"42 ".repeat(1_700)}answer ends here`;
  const childId = "dispatch-timeout-test-child";
  const task = spawnBackgroundSubagentTask({
    subagentType: "fork",
    displayType: "Dispatch",
    description: "Find a number",
    prompt: "Find a number",
    timeoutMs: 25,
    deps: {
      spawnSubagentImpl: async (...args) => {
        const [, , , id, signal] = args;
        const onSpawn = args[19];
        await Bun.sleep(60);
        expect(signal?.aborted).toBe(false);
        onSpawn?.();
        recordTaskProgressText(id, "Earlier text");
        recordTaskProgressText(id, fullText);
        const scope = {
          agentId: "agent-dispatch-parent",
          conversationId: "conv-dispatch",
        };
        updateSubagent(id, scope);
        registerSubagent(
          childId,
          "fork",
          "Child",
          undefined,
          true,
          false,
          scope,
        );
        registerSubagentAbortHook(childId, () => {
          childAborted = true;
        });
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { success: true, agentId: "", report: "late result" };
      },
      runSubagentStopHooksImpl: async () => ({
        blocked: false,
        errored: false,
        feedback: [],
        results: [],
      }),
      addToMessageQueueImpl: (message) => {
        notifications.push(JSON.stringify(message));
      },
    },
  });
  try {
    appendToOutputFile(task.outputFile, "Partial finding: 42\n");
    await backgroundTasks.get(task.taskId)?.completion;
    expect(aborted).toBe(true);
    expect(childAborted).toBe(true);
    expect(backgroundTasks.get(task.taskId)?.status).toBe("timed_out");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<status>timed_out</status>");
    expect(notifications[0]).toContain(fullText);
    expect(notifications[0]).not.toContain("Earlier text");
    expect(notifications[0]).not.toContain("late result");
  } finally {
    clearBackgroundTaskCleanup(task.taskId);
    backgroundTasks.delete(task.taskId);
    clearSubagentAbortHook(childId);
    updateSubagent(childId, { cancelPending: undefined });
    clearSubagentsByIds([task.subagentId, childId]);
  }
});

test("stopDispatchScope cancels conversation wakes alongside background jobs and conversation", async () => {
  const scope = {
    agentId: "agent-wake-stop",
    conversationId: "conv-wake-stop",
  };
  let persisted = false;
  backgroundProcesses.set("monitor-dispatch-1", {
    kind: "monitor",
    description: "watch",
    process: { kill: () => undefined },
    command: "sleep 60",
    stdout: [],
    stderr: [],
    status: "running",
    exitCode: null,
    runtimeScope: scope,
    persistState: async () => {
      await Bun.sleep(10);
      persisted = true;
    },
  });
  const cancelWakesSpy = spyOn(
    wakeModule,
    "cancelConversationWakes",
  ).mockResolvedValue(undefined);
  const cancelConversationSpy = spyOn(
    getBackend(),
    "cancelConversation",
  ).mockResolvedValue({});
  try {
    await stopDispatchScope(scope, "Dispatch timed out");
    expect(cancelWakesSpy).toHaveBeenCalledWith(scope);
    expect(cancelConversationSpy).toHaveBeenCalledWith(scope.conversationId);
    expect(persisted).toBe(true);
    expect(backgroundProcesses.get("monitor-dispatch-1")?.status).toBe(
      "failed",
    );
  } finally {
    cancelWakesSpy.mockRestore();
    cancelConversationSpy.mockRestore();
    clearBackgroundProcessCleanup("monitor-dispatch-1");
    backgroundProcesses.delete("monitor-dispatch-1");
  }
});

test("local subagent wait timeout aborts the task and cancels its wakes", async () => {
  const scope = {
    agentId: "agent-local-timeout",
    conversationId: "conv-local-timeout",
  };
  const cancelWakesSpy = spyOn(
    wakeModule,
    "cancelConversationWakes",
  ).mockResolvedValue(undefined);
  const cancelConversationSpy = spyOn(
    getBackend(),
    "cancelConversation",
  ).mockResolvedValue({});
  let aborted = false;
  const lifecycle = new SubagentLifecycle({
    taskId: "task-local-timeout",
    description: "local wait",
    waitTimeoutMs: 25,
  });
  const task = spawnBackgroundSubagentTask({
    taskId: "task-local-timeout",
    lifecycle,
    subagentType: "fork",
    description: "local wait",
    prompt: "wait on job",
    existingAgentId: scope.agentId,
    existingConversationId: scope.conversationId,
    deps: {
      spawnSubagentImpl: async (...args) => {
        const signal = args[4];
        lifecycle.handle({
          type: "background_changed",
          jobs: [{ id: "mon_1", label: "watch" }],
        });
        lifecycle.handle({ type: "turn_ended", text: "Waiting on monitor." });
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { success: false, agentId: scope.agentId, report: "" };
      },
      runSubagentStopHooksImpl: async () => ({
        blocked: false,
        errored: false,
        feedback: [],
        results: [],
      }),
      addToMessageQueueImpl: () => undefined,
    },
  });
  try {
    await backgroundTasks.get(task.taskId)?.completion;
    expect(aborted).toBe(true);
    expect(lifecycle.outcome?.status).toBe("timed_out");
    expect(cancelWakesSpy).toHaveBeenCalledWith(scope);
    expect(cancelConversationSpy).toHaveBeenCalledWith(scope.conversationId);
  } finally {
    cancelWakesSpy.mockRestore();
    cancelConversationSpy.mockRestore();
    clearBackgroundTaskCleanup(task.taskId);
    backgroundTasks.delete(task.taskId);
    clearSubagentsByIds([task.subagentId]);
  }
});
