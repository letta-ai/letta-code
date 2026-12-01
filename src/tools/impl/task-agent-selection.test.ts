import { expect, test } from "bun:test";
import { resolveTaskAgentSelection } from "./task-agent-selection";

test("requires a harness and rejects presets when explicit selection is enabled", () => {
  const previous = process.env.REQUIRE_SUBAGENT_HARNESS_TYPE;
  try {
    process.env.REQUIRE_SUBAGENT_HARNESS_TYPE = "1";
    const error =
      "Pass harness explicitly (letta, antigravity, claude-code, codex, opencode, cursor).";
    expect(resolveTaskAgentSelection({})).toEqual({ error });
    expect(resolveTaskAgentSelection({ harness: " " })).toEqual({ error });
    expect(
      resolveTaskAgentSelection({ harness: "letta", subagent_type: "recall" }),
    ).toEqual({
      error: `subagent_type is not available when REQUIRE_SUBAGENT_HARNESS_TYPE is set. ${error}`,
    });
    expect(resolveTaskAgentSelection({ harness: "letta" })).toEqual({
      selection: { kind: "letta", subagentType: "fork" },
    });
    expect(resolveTaskAgentSelection({ harness: "codex" })).toEqual({
      selection: { kind: "external", type: "codex" },
    });

    delete process.env.REQUIRE_SUBAGENT_HARNESS_TYPE;
    expect(resolveTaskAgentSelection({ subagent_type: "recall" })).toEqual({
      selection: { kind: "letta", subagentType: "recall" },
    });
    expect(resolveTaskAgentSelection({})).toEqual({
      selection: { kind: "letta", subagentType: "fork" },
    });
  } finally {
    if (previous === undefined) {
      delete process.env.REQUIRE_SUBAGENT_HARNESS_TYPE;
    } else {
      process.env.REQUIRE_SUBAGENT_HARNESS_TYPE = previous;
    }
  }
});
