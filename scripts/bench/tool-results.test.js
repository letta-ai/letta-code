import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResults } from "./tool-results.js";

test("requires completed fixture output for each scoped background receipt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "listener-tool-results-"));
  const errors = [];
  const results = new ToolResults(dir, errors);
  const scope = { agent_id: "agent", conversation_id: "conv" };
  const id = "external_11111111-1111-4111-8111-111111111111";
  const file = join(dir, `${id}.log`);
  const receipt = {
    status: "success",
    tool_return: `Tool Grep is still running with task ID: ${id}\nOutput file: ${file}\nYou will be notified when it completes.`,
  };
  try {
    results.observe(scope, "first", "Grep", receipt);
    expect(await results.settled()).toBe(false);
    await writeFile(file, "");
    expect(await results.settled()).toBe(false);
    await writeFile(file, "Found 1 file\nbench-fixture.txt\n");
    expect(await results.settled()).toBe(true);
    expect(errors).toEqual([]);
    results.observe(scope, "second", "Grep", receipt);
    expect(errors.at(-1)).toContain("Conflicting background task");
    results.observe(scope, "third", "Grep", {
      ...receipt,
      tool_return: receipt.tool_return.replace(
        file,
        join(dir, "unrelated.log"),
      ),
    });
    expect(errors.at(-1)).toContain("Invalid Grep result");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
