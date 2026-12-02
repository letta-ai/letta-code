import { afterEach, describe, expect, test } from "bun:test";
import { EXTERNAL_CODING_AGENT_TYPES } from "./external-coding-agent";
import {
  isExternalAgentHarnessOnly,
  resolveTaskAgentSelection,
} from "./task-agent-selection";

const flag = "LETTA_EXTERNAL_AGENT_HARNESS_ONLY";
const originalValue = process.env[flag];

afterEach(() => {
  if (originalValue === undefined) delete process.env[flag];
  else process.env[flag] = originalValue;
});

describe("external-only Agent harness selection", () => {
  test.each(["1", "true", "TRUE", "TrUe"])("enables with %s", (value) => {
    expect(isExternalAgentHarnessOnly({ [flag]: value })).toBe(true);
  });

  test.each([undefined, "", "0", "false", "yes"])(
    "is disabled with %s",
    (value) => {
      expect(isExternalAgentHarnessOnly({ [flag]: value })).toBe(false);
    },
  );

  test("requires a supported external harness and disallows presets", () => {
    process.env[flag] = "1";
    for (const args of [
      {},
      { harness: " " },
      { harness: null },
      { harness: "letta" },
      { harness: "unknown" },
      { harness: "codex", subagent_type: "recall" },
      { harness: "codex", subagent_type: null },
    ]) {
      expect(resolveTaskAgentSelection(args)).toMatchObject({
        error: expect.stringContaining(EXTERNAL_CODING_AGENT_TYPES.join(", ")),
      });
    }

    for (const type of EXTERNAL_CODING_AGENT_TYPES) {
      expect(resolveTaskAgentSelection({ harness: type })).toEqual({
        selection: { kind: "external", type },
      });
    }
    expect(
      resolveTaskAgentSelection({ harness: "codex", fork_context: "yes" }),
    ).toEqual({ error: "fork_context must be a boolean" });
  });

  test("defaults to Letta and accepts presets when disabled", () => {
    process.env[flag] = "0";
    expect(resolveTaskAgentSelection({})).toEqual({
      selection: { kind: "letta", subagentType: "fork" },
    });
    expect(resolveTaskAgentSelection({ subagent_type: "recall" })).toEqual({
      selection: { kind: "letta", subagentType: "recall" },
    });
  });
});
