import { expect, test } from "bun:test";
import { EXTERNAL_CODING_AGENT_TYPES } from "./external-coding-agent";
import { resolveTaskAgentSelection } from "./task-agent-selection";

test("listener launch arguments resolve local and external workers", () => {
  expect(resolveTaskAgentSelection({})).toEqual({
    selection: { kind: "letta", subagentType: "fork" },
  });
  expect(resolveTaskAgentSelection({ subagent_type: "recall" })).toEqual({
    selection: { kind: "letta", subagentType: "recall" },
  });
  for (const type of EXTERNAL_CODING_AGENT_TYPES) {
    expect(resolveTaskAgentSelection({ harness: type })).toEqual({
      selection: { kind: "external", type },
    });
  }
  expect(
    resolveTaskAgentSelection({ harness: "codex", fork_context: "yes" }),
  ).toEqual({
    error: "fork_context must be a boolean",
  });
});
