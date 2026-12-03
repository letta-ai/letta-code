import { expect, test } from "bun:test";
import { buildSubagentArgs } from "@/agent/subagents/manager";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";
import { prepareToolExecutionContextForResolvedTarget } from "@/tools/toolset";

test("recall advertises the inherited toolset and rejects other tools at execution", async () => {
  const args = buildSubagentArgs(
    "recall",
    {
      name: "recall",
      description: "",
      systemPrompt: "",
      allowedTools: ["Bash", "Read"],
      recommendedModel: "inherit",
      skills: [],
      fork: true,
      launchProfile: "default",
    },
    null,
    "Recall earlier work",
    "agent-parent",
    "conv-fork",
  );
  expect(args).not.toContain("--tools");

  await runWithRuntimeContext(
    {
      executionSettings: {
        recall_fork: true,
        allowed_tools: [],
        disallowed_tools: [],
        disable_memory_guard: false,
      },
    },
    async () => {
      const prepared = await prepareToolExecutionContextForSpecificTools([
        "Bash",
        "Read",
        "Write",
      ]);
      expect(prepared.clientTools.map((tool) => tool.name)).toContain("Write");
      expect(
        await executeTool("Write", {}, { toolContextId: prepared.contextId }),
      ).toEqual({
        status: "error",
        toolReturn: "Recall can only execute these tools: Bash, Read.",
      });
    },
  );
});

test("Codex recall can execute exec_command and rejects apply_patch", async () => {
  await runWithRuntimeContext(
    {
      executionSettings: {
        recall_fork: true,
        allowed_tools: [],
        disallowed_tools: [],
        disable_memory_guard: false,
      },
    },
    async () => {
      const { preparedToolContext } =
        await prepareToolExecutionContextForResolvedTarget({
          toolsetPreference: "codex",
        });
      const options = { toolContextId: preparedToolContext.contextId };
      const result = await executeTool(
        "exec_command",
        { cmd: "printf recall-ok" },
        options,
      );
      expect(result.status).toBe("success");
      expect(JSON.stringify(result.toolReturn)).toContain("recall-ok");
      expect(await executeTool("apply_patch", {}, options)).toEqual({
        status: "error",
        toolReturn:
          "Recall can only execute these tools: exec_command, write_stdin.",
      });
    },
  );
});
