import { expect, test } from "bun:test";
import Ajv from "ajv";
import { DEFAULT_SUBAGENT_COMPUTER_ENV_VAR } from "./impl/subagent-computer";
import HandoffSchema from "./schemas/Handoff.json";
import { buildHandoffSchema } from "./task-tool-assets";

test("describes where a Handoff launch with no computer will run", () => {
  expect(buildHandoffSchema({})).toBe(HandoffSchema);
  expect(
    buildHandoffSchema({ [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "self" }),
  ).toBe(HandoffSchema);

  const cloud = buildHandoffSchema({
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: " cloud ",
  }).properties.computer.description;
  expect(cloud).toContain("Defaults to a fresh Cloud sandbox");
  expect(cloud).toContain('Use "local" for this machine');
  expect(cloud).toContain("Other machines cannot access this machine's files.");

  const remote = buildHandoffSchema({
    [DEFAULT_SUBAGENT_COMPUTER_ENV_VAR]: "workstation",
  }).properties.computer.description;
  expect(remote).toContain('Defaults to the connected computer "workstation"');
  expect(remote).toContain("a connected computer name or ID");
  expect(remote).toContain(
    "Other machines cannot access this machine's files.",
  );
});

test("external-only mode excludes Letta from the Handoff schema", () => {
  const schema = buildHandoffSchema({ LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "1" });
  const validate = new Ajv().compile(schema);
  const input = { description: "Check build", prompt: "Run the build" };
  expect(validate({ ...input, harness: "letta" })).toBe(false);
  expect(validate({ ...input, harness: "codex" })).toBe(true);
});
