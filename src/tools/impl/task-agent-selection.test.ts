import { afterEach, describe, expect, test } from "bun:test";
import { EXTERNAL_CODING_AGENT_TYPES } from "./external-coding-agent";
import {
  isExternalAgentHarnessOnly,
  resolveTaskAgentSelection,
  resolveTaskLaunchPath,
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

test("legacy tool calls use the local errand path when placement allows", () => {
  process.env[flag] = "0";
  for (const args of [{}, { subagent_type: "recall" }, { harness: "letta" }]) {
    expect(resolveTaskLaunchPath(args)).toBe("dispatch");
    expect(resolveTaskLaunchPath(args, "cloud")).toBe("legacy");
    for (const placement of [
      { agent_id: "agent-existing" },
      { conversation_id: "conv-existing" },
      { computer: "local" },
      { computer: "cloud" },
    ])
      expect(resolveTaskLaunchPath({ ...args, ...placement })).toBe("legacy");
  }
  expect(resolveTaskLaunchPath({ harness: "codex" })).toBe("legacy");
  process.env[flag] = "1";
  expect(resolveTaskLaunchPath({ harness: "letta" })).toBe("legacy");
  expect(resolveTaskAgentSelection({ subagent_type: "recall" }, true)).toEqual({
    selection: { kind: "letta", subagentType: "recall" },
  });
});
