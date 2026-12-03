import { expect, test } from "bun:test";
import { EXTERNAL_CODING_AGENT_TYPES } from "./impl/external-coding-agent";
import { DEFAULT_SUBAGENT_COMPUTER_ENV_VAR } from "./impl/subagent-computer";
import TaskSchema from "./schemas/Task.json";
import { buildTaskSchema } from "./tool-definitions";

test("describes where an Agent launch with no computer will run", () => {
  expect(buildTaskSchema({})).toBe(TaskSchema);
  expect(buildTaskSchema({ [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "self" })).toBe(
    TaskSchema,
  );

  const cloud = buildTaskSchema({
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: " cloud ",
  }).properties.computer.description;
  expect(cloud).toContain("Defaults to a fresh Cloud sandbox");
  expect(cloud).toContain('Use "local" for this machine');
  expect(cloud).toContain("Other machines cannot access this machine's files.");

  const remote = buildTaskSchema({
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "workstation",
  }).properties.computer.description;
  expect(remote).toContain('Defaults to the connected computer "workstation"');
  expect(remote).toContain("a connected computer name or ID");
  expect(remote).toContain(
    "Other machines cannot access this machine's files.",
  );
});

test("requires an external harness in the Agent schema only when enabled", () => {
  const enabled = buildTaskSchema({
    LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "TRUE",
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "cloud",
  });
  expect(enabled.required).toEqual(["description", "prompt", "harness"]);
  expect(enabled.properties.harness.enum).toEqual([
    ...EXTERNAL_CODING_AGENT_TYPES,
  ]);
  expect(enabled.properties.harness.description).not.toContain("Defaults");
  expect(enabled.properties).not.toHaveProperty("subagent_type");
  expect(enabled.properties.computer.description).toContain(
    "fresh Cloud sandbox",
  );
  expect(enabled.properties.computer.description).not.toContain(
    "memory and recall",
  );

  const disabled = buildTaskSchema({ LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "0" });
  expect(disabled.required).toEqual(["description", "prompt", "harness"]);
  expect(disabled.properties.harness.enum).toContain("letta");
  expect(disabled.properties).not.toHaveProperty("subagent_type");
});
