import { expect, test } from "bun:test";
import { buildSubagentArgs } from "@/agent/subagents/manager";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";
import { prepareToolExecutionContextForResolvedTarget } from "@/tools/toolset";

test.each([
  { name: "recall", allowedTools: ["Bash", "Read"], expected: "Bash, Read" },
  { name: "explore", allowedTools: ["Read"], expected: "Read" },
])(
  "$name advertises the inherited toolset and rejects other tools at execution",
  async ({ name, allowedTools, expected }) => {
    const args = buildSubagentArgs(
      name,
      {
        name,
        description: "",
        systemPrompt: "",
        allowedTools: [...allowedTools],
        recommendedModel: "inherit",
        skills: [],
        fork: true,
        launchProfile: "default",
        sandbox: name === "recall" ? "read-only" : "none",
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
          runtime_allowed_tools: [...allowedTools],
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
        expect(prepared.clientTools.map((tool) => tool.name)).toContain(
          "Write",
        );
        expect(
          await executeTool("Write", {}, { toolContextId: prepared.contextId }),
        ).toEqual({
          status: "error",
          toolReturn: `Tool "Write" is not allowed in this forked subagent. Allowed tools: ${expected}.`,
        });
      },
    );
  },
);

test("Codex recall can execute exec_command and rejects apply_patch", async () => {
  await runWithRuntimeContext(
    {
      executionSettings: {
        runtime_allowed_tools: ["Bash", "Read"],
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
          'Tool "apply_patch" is not allowed in this forked subagent. Allowed tools: exec_command, write_stdin.',
      });
    },
  );
});
