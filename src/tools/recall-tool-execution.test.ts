import { expect, test } from "bun:test";
import { buildSubagentArgs } from "@/agent/subagents/manager";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";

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
        toolReturn: "Recall can only execute Bash and Read.",
      });
    },
  );
});
