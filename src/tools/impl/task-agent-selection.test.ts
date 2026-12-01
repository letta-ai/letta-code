import { expect, test } from "bun:test";
import {
  applySubagentPreset,
  resolveTaskAgentSelection,
} from "./task-agent-selection";

test("requires a harness or preset when explicit selection is enabled", () => {
  const previous = process.env.REQUIRE_SUBAGENT_HARNESS_TYPE;
  try {
    process.env.REQUIRE_SUBAGENT_HARNESS_TYPE = "1";
    const error =
      "Pass harness explicitly (letta, antigravity, claude-code, codex, opencode, cursor) or specify a subagent_type preset.";
    expect(resolveTaskAgentSelection({})).toEqual({ error });
    expect(resolveTaskAgentSelection({ harness: " " })).toEqual({ error });
    expect(resolveTaskAgentSelection({ subagent_type: "recall" })).toEqual({
      selection: { kind: "letta", subagentType: "recall" },
    });
    const presetArgs = {
      description: "Recall prior work",
      harness: "letta" as const,
      subagent_type: "recall",
    };
    const presetSelection = {
      selection: { kind: "letta" as const, subagentType: "recall" },
    };
    expect(resolveTaskAgentSelection(presetArgs)).toEqual(presetSelection);
    const normalizedPreset = applySubagentPreset(presetArgs);
    expect(normalizedPreset.harness).toBeUndefined();
    expect(resolveTaskAgentSelection(normalizedPreset)).toEqual(
      presetSelection,
    );
    expect(resolveTaskAgentSelection({ harness: "letta" })).toEqual({
      selection: { kind: "letta", subagentType: "fork" },
    });
    expect(resolveTaskAgentSelection({ harness: "codex" })).toEqual({
      selection: { kind: "external", type: "codex" },
    });

    delete process.env.REQUIRE_SUBAGENT_HARNESS_TYPE;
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
