import { expect, test } from "bun:test";
import Ajv from "ajv";
import {
  clearSubagentAbortHook,
  clearSubagentsByIds,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state";
import { runWithRuntimeContext } from "@/runtime-context";
import AgentSchema from "@/tools/schemas/Agent.json";
import { buildHandoffSchema } from "@/tools/task-tool-assets";
import {
  appendToOutputFile,
  backgroundTasks,
  clearBackgroundTaskCleanup,
} from "./process_manager";
import { agent, handoff } from "./subagent-tools";
import { spawnBackgroundSubagentTask } from "./task";
import { recordTaskProgressText } from "./task-transcript";

test("validates the local Agent and Handoff schema boundaries", () => {
  const ajv = new Ajv();
  const validateAgent = ajv.compile(AgentSchema);
  expect(validateAgent({ description: "Find a number" })).toBe(true);
  for (const args of [
    { harness: "letta" },
    { computer: "cloud" },
    { cloud: {} },
    { mcp: { inherit: false } },
    { timeout_seconds: 120 },
  ]) {
    expect(validateAgent({ description: "Find a number", ...args })).toBe(
      false,
    );
  }

  const validateHandoff = ajv.compile(buildHandoffSchema({}));
  const assignment = {
    description: "Update docs",
    prompt: "Update the install instructions and verify the command.",
  };
  expect(validateHandoff(assignment)).toBe(false);
  expect(
    validateHandoff({ description: assignment.description, harness: "codex" }),
  ).toBe(false);
  expect(
    validateHandoff({ ...assignment, harness: "letta", computer: "local" }),
  ).toBe(true);
  expect(
    validateHandoff({ ...assignment, harness: "codex", skills: ["example"] }),
  ).toBe(true);
  expect(
    validateHandoff({ ...assignment, harness: "codex", skills: [7] }),
  ).toBe(false);
});

test("rejects cross-tool arguments at execution even with the legacy flag set", async () => {
  const flag = "LETTA_EXTERNAL_AGENT_HARNESS_ONLY";
  const before = process.env[flag];
  process.env[flag] = "1";
  try {
    const assignment = { description: "Search" };
    for (const args of [
      { computer: "cloud" },
      { harness: "codex" },
      { timeout_seconds: 120 },
    ]) {
      expect(await agent({ ...assignment, ...args })).toMatchObject({
        status: "error",
        content: expect.stringContaining("Unsupported Agent argument"),
      });
    }
    expect(await agent({ ...assignment, fork_context: false })).toMatchObject({
      status: "error",
      content: expect.stringContaining("prompt is required unless"),
    });
    expect(await handoff({ ...assignment, harness: "codex" })).toMatchObject({
      status: "error",
      content: expect.stringContaining("prompt is required"),
    });
    expect(
      await handoff({ ...assignment, prompt: "Search", harness: "letta" }),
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
      description: "Use a skill",
      prompt: "Review the project.",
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
