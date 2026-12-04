import { expect, spyOn, test } from "bun:test";
import Ajv from "ajv";
import {
  clearSubagentAbortHook,
  clearSubagentsByIds,
  registerSubagent,
  registerSubagentAbortHook,
  updateSubagent,
} from "@/agent/subagent-state";
import * as subagentManager from "@/agent/subagents/manager";
import * as backendModule from "@/backend";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";
import AgentSchema from "@/tools/schemas/Agent.json";
import { buildHandoffSchema } from "@/tools/task-tool-assets";
import * as messageQueue from "@/utils/message-queue-bridge";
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
  expect(validateHandoff({ ...assignment, harness: "codex" })).toBe(true);
});

test("keeps legacy aliases callable without advertising them or widening an allowlist", async () => {
  const { clientTools, contextId } =
    await prepareToolExecutionContextForSpecificTools(["Task", "Dispatch"]);
  expect(clientTools.map((tool) => tool.name)).toEqual(["Handoff", "Agent"]);
  expect(
    clientTools.find((tool) => tool.name === "Agent")?.description,
  ).toContain("## Available Agents");
  expect(
    clientTools.find((tool) => tool.name === "Handoff")?.description,
  ).not.toContain("## Available Agents");

  const scoped = await prepareToolExecutionContextForSpecificTools(
    ["Handoff", "Agent"],
    { clientToolAllowlist: ["Dispatch"] },
  );
  expect(scoped.clientTools.map((tool) => tool.name)).toEqual(["Agent"]);
  expect(
    await executeTool(
      "Dispatch",
      { description: "Search", timeout_seconds: 60 },
      {
        toolContextId: contextId,
      },
    ),
  ).toMatchObject({
    status: "error",
    toolReturn: expect.stringContaining("timeout_seconds"),
  });
  expect(
    await executeTool(
      "Task",
      { description: "Search", harness: "codex" },
      {
        toolContextId: contextId,
      },
    ),
  ).toMatchObject({
    status: "error",
    toolReturn: expect.stringContaining("prompt is required"),
  });
  expect(
    await executeTool(
      "Task",
      { description: "Search", prompt: "Search", harness: "codex" },
      {
        toolContextId: scoped.contextId,
      },
    ),
  ).toMatchObject({
    status: "error",
    toolReturn: expect.stringContaining("not found"),
  });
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

test.each([
  [undefined, "0", "", undefined],
  ["workstation", "0", "", "workstation"],
  ["local", "external", "workstation", "workstation"],
  [undefined, "1", "", "cloud"],
] as const)(
  "dispatches Letta Handoff with computer %s and local restriction %s",
  async (computer, restriction, defaultComputer, destination) => {
    const env = {
      LETTA_BASE_URL: "https://api.letta.com",
      LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "0",
      LETTA_DEFAULT_SUBAGENT_COMPUTER: defaultComputer,
      LETTA_FORBID_LOCAL_SUBAGENTS: restriction,
    };
    const saved = Object.keys(env).map(
      (key) => [key, process.env[key]] as const,
    );
    const getBackend = spyOn(backendModule, "getBackend").mockReturnValue(
      new backendModule.APIBackend(),
    );
    const spawn = spyOn(subagentManager, "spawnSubagent").mockResolvedValue({
      success: true,
      agentId: "",
      report: "Build passed.",
    });
    const notify = spyOn(messageQueue, "addToMessageQueue").mockImplementation(
      () => {},
    );
    try {
      Object.assign(process.env, env);
      const result = await handoff({
        description: "Check build",
        prompt: "Run the build",
        harness: "letta",
        fork_context: false,
        computer,
        signal: AbortSignal.timeout(2_000),
      });
      expect(result).toContain("Task running in background");
      expect(spawn.mock.calls.map((call) => call[14])).toEqual([destination]);
    } finally {
      const subagentId = spawn.mock.calls[0]?.[3];
      for (const [id, task] of backgroundTasks) {
        if (!subagentId || task.subagentId !== subagentId) continue;
        await task.completion;
        clearBackgroundTaskCleanup(id);
        backgroundTasks.delete(id);
      }
      if (subagentId) clearSubagentsByIds([subagentId]);
      spawn.mockRestore();
      notify.mockRestore();
      getBackend.mockRestore();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);

test("Agent respects the all-workers local placement guardrail", async () => {
  const key = "LETTA_FORBID_LOCAL_SUBAGENTS";
  const previous = process.env[key];
  try {
    process.env[key] = "all";
    expect(
      await agent({ description: "Search", prompt: "Search" }),
    ).toMatchObject({
      status: "error",
      content: expect.stringContaining("requires local subagent launches"),
    });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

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
