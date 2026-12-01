import { expect, test } from "bun:test";
import { DEFAULT_SUBAGENT_COMPUTER_ENV_VAR } from "./impl/subagent-computer";
import TaskSchema from "./schemas/Task.json";
import TaskRequireHarnessSchema from "./schemas/TaskRequireHarness.json";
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
  expect(schema.required).toEqual(["description", "harness"]);
  expect(schema.properties).not.toHaveProperty("subagent_type");
  expect(schema.properties.harness.description).not.toContain(
    "Defaults to letta",
  );
  expect(schema.properties.fork_context.description).not.toContain(
    "subagent_type",
  );
  expect(buildTaskSchema({ REQUIRE_SUBAGENT_HARNESS_TYPE: "1" })).toBe(
    TaskRequireHarnessSchema,
  );
  expect(buildTaskSchema({}).required).toEqual(["description"]);
  expect(buildTaskSchema({}).properties).toHaveProperty("subagent_type");
  expect(schema.properties.computer.description).toContain(
    "Omitting computer sends subagents to a fresh Cloud sandbox",
  );
  expect(buildTaskSchema({}).properties.harness.description).toContain(
    "Defaults to letta (a Letta subagent).",
  );
});

test("advertises presets only when the Agent schema accepts them", async () => {
  for (const enabled of [false, true]) {
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { prepareToolExecutionContextForSpecificTools } from "./src/tools/manager";
        const { clientTools } = await prepareToolExecutionContextForSpecificTools(["Task"]);
        const tool = clientTools.find(({ name }) => name === "Agent");
        if (!tool) throw new Error("Missing Agent tool");
        process.exit(tool.description.includes("## Available Agents") === ${!enabled} ? 0 : 1);
      `,
      ],
      {
        cwd: new URL("../../", import.meta.url).pathname,
        env: {
          ...process.env,
          REQUIRE_SUBAGENT_HARNESS_TYPE: enabled ? "1" : "",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [code, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
  }
});
