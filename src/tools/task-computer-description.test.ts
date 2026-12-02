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
  expect(cloud).toContain(
    "Omitting computer sends subagents to a fresh Cloud sandbox, where this machine's files are unavailable",
  );
  expect(cloud).toContain(
    "memory and recall subagents always stay on this machine",
  );
  expect(cloud).toContain('Pass "local" to stay on this machine');
  expect(cloud).toContain("Fails fast if the device is offline");

  const remote = buildTaskSchema({
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "workstation",
  }).properties.computer.description;
  expect(remote).toContain(
    'the connected computer "workstation"; unless that is this machine',
  );
  expect(remote).toContain("Prefer a stable device ID or computer name");
});

test("requires an external harness in the Agent schema only when enabled", () => {
  const enabled = buildTaskSchema({
    LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "TRUE",
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "cloud",
  });
  expect(enabled.required).toEqual(["description", "harness"]);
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
  expect(disabled.required).toEqual(["description"]);
  expect(disabled.properties.harness.enum).toContain("letta");
  expect(disabled.properties).toHaveProperty("subagent_type");
});
