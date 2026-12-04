import { expect, test } from "bun:test";
import { DEFAULT_SUBAGENT_COMPUTER_ENV_VAR } from "./impl/subagent-computer";
import HandoffSchema from "./schemas/Handoff.json";
import { buildHandoffSchema } from "./tool-definitions";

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
