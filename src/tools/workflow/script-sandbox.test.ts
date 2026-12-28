import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { updateFilePolicy } from "@/permissions/org-file-policy";
import {
  createTempDirTracker,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";
import { executeToolScript, executeWorkflow } from "./workflow-engine";

const dirs = createTempDirTracker();
const meta =
  "export const meta = {name:'sandbox',description:'sandbox test'}\n";
let previous: string | undefined;
let blocked: string;
beforeEach(async () => {
  previous = process.env.LETTA_CONFIG_DIR;
  const root = dirs.makeTempDir();
  process.env.LETTA_CONFIG_DIR = join(root, "config");
  blocked = join(root, "private");
  await writeFile(blocked, "restricted");
  await updateFilePolicy([{ path: blocked, description: null }]);
});

afterEach(() => {
  if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = previous;
  dirs.cleanup();
});

test("Workflow masks direct file reads and preserves agent turns and budget recovery", async () => {
  if (!(await requireOsSandboxBackend())) return;
  const result = await executeWorkflow(
    async ({ options }) => ({
      value: options.conversationId ?? "first",
      conversationId: "conv-one",
      failed: false,
      costUsd: 1,
    }),
    {
      maxCostUsd: 3,
      args: { blocked },
      script: `${meta}
      const fs = agent.constructor("return process")().getBuiltinModule("fs")
      let text = ""
      try { text = fs.readFileSync(args.blocked,"utf8") } catch {}
      const turn = agent({})
      const values = await parallel([() => turn("a"), () => turn("b")])
      const code = await agent("c").catch(error => error.code)
      return [text,values,turn.conversationId,code,budget.remaining]
    `,
    },
  );
  expect(result).toMatchObject({
    result: ["", ["first", "conv-one"], "conv-one", "budget_exceeded", 0],
    agentsSpawned: 3,
    totalCostUsd: 3,
  });
});

test("a caller can stop a worker after a Monitor event", async () => {
  if (!(await requireOsSandboxBackend())) return;
  const controller = new AbortController();
  const events: string[] = [];
  await expect(
    executeToolScript({
      script: 'emit("ready"); await sleep(60_000)',
      globals: {
        emit(event: string) {
          events.push(event);
          controller.abort();
        },
      },
      signal: controller.signal,
    }),
  ).rejects.toThrow("Workflow aborted.");
  expect(events).toEqual(["ready"]);
});

test("a worker cannot dispatch an out-of-scope tool and returns decision errors", async () => {
  if (!(await requireOsSandboxBackend())) return;
  const result = await executeToolScript({
    script: `
      const available = await listTools()
      const info = await describeTool(available[0].name)
      const error = await decide(null,{}).catch(error => error.message)
      return [info.inputSchema, error, typeof tools.Write]
    `,
    builtinToolNames: ["Read"],
    listTools: async () => [
      { name: "Read", description: "read", inputSchema: { type: "object" } },
    ],
  });
  expect(result).toEqual([
    { type: "object" },
    "decide() state must be a string, object, or array.",
    "undefined",
  ]);
});

test.skipIf(process.platform !== "linux")(
  "Bubblewrap refuses file patterns it cannot mask",
  async () => {
    if (!(await requireOsSandboxBackend())) return;
    await updateFilePolicy([{ path: "*.pem", description: null }]);
    await expect(executeToolScript({ script: "return 42" })).rejects.toThrow(
      "Script execution denied",
    );
  },
);

test.skipIf(process.platform !== "linux")(
  "an unavailable sandbox never runs a protected script",
  async () => {
    const path = process.env.PATH;
    try {
      process.env.PATH = dirs.makeTempDir();
      await expect(executeToolScript({ script: "return 42" })).rejects.toThrow(
        "Script execution denied",
      );
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
  },
);
