import { expect, test } from "bun:test";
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

test("requires an explicit harness only when enabled", () => {
  const schema = buildTaskSchema({
    REQUIRE_SUBAGENT_HARNESS_TYPE: "TrUe",
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "cloud",
  });
  expect(schema.properties.harness.description).toContain(
    "Ignored when subagent_type is set.",
  );
  expect(schema.properties.harness.description).not.toContain(
    "Defaults to letta",
  );
  expect(schema.required).toEqual(["description", "harness"]);
  expect(
    buildTaskSchema({ REQUIRE_SUBAGENT_HARNESS_TYPE: "1" }).required,
  ).toContain("harness");
  expect(buildTaskSchema({}).required).not.toContain("harness");
  expect(schema.properties.computer.description).toContain(
    "Omitting computer sends subagents to a fresh Cloud sandbox",
  );
  expect(buildTaskSchema({}).properties.harness.description).toContain(
    "Defaults to letta (a Letta subagent).",
  );
});
