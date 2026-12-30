import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getCommandPolicyPath,
  updateCommandPolicy,
} from "@/permissions/org-command-policy";
import {
  getFilePolicyPath,
  updateFilePolicy,
} from "@/permissions/org-file-policy";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  createTempDirTracker,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";
import * as shellSandbox from "@/tools/impl/shell-sandbox";
import { runScriptWorker } from "./script-sandbox";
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

test("a worker keeps synchronous state separate from pending tool replies", async () => {
  if (!(await requireOsSandboxBackend())) return;
  const text = "data\n".repeat(64 * 1024);
  let stored: string | undefined;
  const result = await executeToolScript({
    script: `
      const pending = listTools()
      store("item", args.text)
      const value = load("item")
      const [tool] = await pending
      return [value === args.text, tool.description === args.text + "tool"]
    `,
    args: { text },
    globals: {
      store(_key: string, value: string) {
        stored = value;
      },
      load: () => stored,
    },
    listTools: async () => [
      { name: "Read", description: `${text}tool`, inputSchema: {} },
    ],
  });
  expect(result).toEqual([true, true]);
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
  "without a backend, only scripts with no restrictions can run",
  async () => {
    const path = process.env.PATH;
    try {
      process.env.PATH = dirs.makeTempDir();
      const run = () => executeToolScript({ script: "return 42" });
      await expect(run()).rejects.toThrow("Script execution denied");

      await updateFilePolicy([]);
      await updateCommandPolicy([{ command: "git push", description: null }]);
      await expect(run()).rejects.toThrow("Script execution denied");

      await updateCommandPolicy([]);
      expect(await run()).toBe(42);

      const isolationRoot = dirs.makeTempDir();
      const root = join(isolationRoot, "workspace");
      await mkdir(root);
      await expect(
        runWithRuntimeContext(
          { workspaceSandbox: { root, isolationRoot } },
          run,
        ),
      ).rejects.toThrow("workspace sandbox requires a kernel sandbox backend");
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
  },
);

test("invalid or unreadable policies fail closed before a script runs", async () => {
  const config = dirs.makeTempDir();
  process.env.LETTA_CONFIG_DIR = config;
  await mkdir(join(config, "policy"));
  await writeFile(getFilePolicyPath(), "{}");
  const run = () => executeToolScript({ script: "return 42" });
  await expect(run()).rejects.toThrow("Invalid organization file policy");
  await writeFile(getFilePolicyPath(), "[]");
  await mkdir(getCommandPolicyPath());
  await expect(run()).rejects.toThrow();
});

test.skipIf(process.platform === "win32")(
  "the watchdog tolerates a host pause during sleep but stops a busy worker",
  async () => {
    const sandbox = spyOn(shellSandbox, "applyShellSandbox").mockImplementation(
      async (launcher, _cwd, env) => ({ launcher, env, backend: "bwrap" }),
    );
    const run = (script: string, sleep: () => void) =>
      runScriptWorker(
        {
          script,
          filename: "watchdog.js",
          workflow: false,
          builtinToolNames: [],
        },
        { sleep, log() {} },
        new AbortController().signal,
        { getBudgetError: () => undefined, onBudgetObserved() {} },
      );
    jest.useFakeTimers();
    try {
      const result = await run("await sleep(60_000); return 42", () => {
        jest.setSystemTime(Date.now() + 60_000);
        jest.advanceTimersToNextTimer();
      });
      expect(result).toBe(42);

      await expect(
        run("sleep(60_000); while (true) {}", () => {
          jest.advanceTimersByTime(30_000);
        }),
      ).rejects.toThrow("Script worker timed out.");
    } finally {
      jest.useRealTimers();
      sandbox.mockRestore();
    }
  },
);
