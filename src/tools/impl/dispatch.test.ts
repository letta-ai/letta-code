import { expect, test } from "bun:test";
import Ajv from "ajv";
import {
  clearSubagentAbortHook,
  clearSubagentsByIds,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state";
import { prepareToolExecutionContextForSpecificTools } from "@/tools/manager";
import DispatchSchema from "@/tools/schemas/Dispatch.json";
import { buildTaskSchema } from "@/tools/tool-definitions";
import { dispatch } from "./dispatch";
import {
  appendToOutputFile,
  backgroundTasks,
  clearBackgroundTaskCleanup,
} from "./process_manager";
import { spawnBackgroundSubagentTask, task } from "./task";
import { recordTaskProgressText } from "./task-transcript";

test("allows a title-only Dispatch and requires a prompt and harness for Agent", () => {
  const ajv = new Ajv();
  const validateDispatch = ajv.compile(DispatchSchema);
  expect(validateDispatch({ description: "Find a number" })).toBe(true);
  for (const args of [
    { harness: "letta" },
    { computer: "cloud" },
    { timeout_seconds: 60 },
  ]) {
    expect(validateDispatch({ description: "Find a number", ...args })).toBe(
      false,
    );
  }
  const validateAgent = ajv.compile(buildTaskSchema({}));
  const assignment = {
    description: "Update docs",
    prompt: "Update the install instructions and verify the command.",
  };
  expect(validateAgent(assignment)).toBe(false);
  expect(
    validateAgent({ description: assignment.description, harness: "letta" }),
  ).toBe(false);
  expect(validateAgent({ ...assignment, harness: "letta" })).toBe(true);
});

test("exposes presets only on Dispatch and respects tool allowlists", async () => {
  const { clientTools } = await prepareToolExecutionContextForSpecificTools([
    "Task",
    "Dispatch",
  ]);
  expect(
    clientTools.find((tool) => tool.name === "Dispatch")?.description,
  ).toContain("## Available Agents");
  expect(
    clientTools.find((tool) => tool.name === "Agent")?.description,
  ).not.toContain("## Available Agents");
  const scoped = await prepareToolExecutionContextForSpecificTools(
    ["Task", "Dispatch"],
    { clientToolAllowlist: ["Dispatch"] },
  );
  expect(scoped.clientTools.map((tool) => tool.name)).toEqual(["Dispatch"]);
});

test("validates Dispatch arguments while external-only Agent policy is active", async () => {
  const flag = "LETTA_EXTERNAL_AGENT_HARNESS_ONLY";
  const before = process.env[flag];
  process.env[flag] = "1";
  try {
    expect(
      await dispatch({ description: "Search", timeout_seconds: 60 }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("timeout_seconds"),
    });
    expect(
      await dispatch({ description: "Search", computer: "cloud" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("unsupported Dispatch argument"),
    });
    expect(
      await dispatch({ description: "Search", fork_context: false }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("prompt is required"),
    });
    expect(
      await task({ description: "Search", subagent_type: "recall" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("Agent requires an external harness"),
    });
  } finally {
    if (before === undefined) delete process.env[flag];
    else process.env[flag] = before;
  }
});

test("Dispatch respects the all-workers local placement guardrail", async () => {
  const key = "LETTA_FORBID_LOCAL_SUBAGENTS";
  const previous = process.env[key];
  try {
    process.env[key] = "all";
    expect(
      await dispatch({ description: "Search", prompt: "Search" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("requires local subagent launches"),
    });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("Dispatch aborts at its deadline and sends one terminal notification despite late success", async () => {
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
    expect(notifications).toHaveLength(2);
    const [active, terminal] = notifications;
    expect(active).toContain("<seq>1</seq>");
    expect(active).toContain("<status>active</status>");
    expect(active).not.toContain(fullText);
    expect(terminal).toContain("<seq>2</seq>");
    expect(terminal).toContain("<status>timed_out</status>");
    expect(terminal).toContain(fullText);
    expect(terminal).not.toContain("Earlier text");
    expect(terminal).not.toContain("late result");
  } finally {
    clearBackgroundTaskCleanup(task.taskId);
    backgroundTasks.delete(task.taskId);
    clearSubagentAbortHook(childId);
    updateSubagent(childId, { cancelPending: undefined });
    clearSubagentsByIds([task.subagentId, childId]);
  }
});
