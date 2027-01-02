import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { executeApprovalBatch } from "@/agent/approval-execution";
import { createLocalEphemeralConversation } from "@/agent/ephemeral-conversation";
import { getScopedMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { configureBackendMode, getBackend } from "@/backend";
import { __testOverrideGetClient } from "@/backend/api/client";
import { resolveBackendMode } from "@/backend/backend-mode";
import { prepareHeadlessToolExecutionContext } from "@/headless-tool-context";
import {
  clearModPermissions,
  registerModPermission,
} from "@/mods/permission-registry";
import { updateCommandPolicy } from "@/permissions/org-command-policy";
import { updateFilePolicy } from "@/permissions/org-file-policy";
import { runWithRuntimeContext } from "@/runtime-context";
import { settingsManager } from "@/settings-manager";
import { requireOsSandboxBackend } from "@/test-utils/sandbox-fixture";
import {
  clearCapturedToolExecutionContexts,
  clearExternalTools,
  executeTool,
  registerExternalTools,
  releaseToolExecutionContext,
  setExternalToolExecutor,
} from "@/tools/manager";
import type { RequestScriptApproval } from "@/tools/script-approval";
import {
  prepareToolExecutionContextForResolvedTarget,
  prepareToolExecutionContextForScope,
} from "@/tools/toolset";
import {
  clearPendingMessages,
  type QueuedMessage,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import {
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { workspaceKey } from "@/utils/workspace-trust";
import { backgroundProcesses } from "./process_manager";

const originalHome = process.env.HOME;
const originalLocalDir = process.env.LETTA_LOCAL_BACKEND_DIR;
const originalLocalFlag = process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
const originalMode = resolveBackendMode();
const agentId = "agent-code-mode-test";
const serverPath = fileURLToPath(
  new URL(
    "./dist/index.js",
    import.meta.resolve("@modelcontextprotocol/server-everything/package.json"),
  ),
);
let home: string;
let queued: QueuedMessage[];

beforeEach(async () => {
  queued = [];
  setMessageQueueAdder((message) => queued.push(message));
  await settingsManager.reset();
  home = mkdtempSync(join(tmpdir(), "code-mode-test-"));
  process.env.HOME = home;
  process.env.LETTA_LOCAL_BACKEND_DIR = join(home, "local");
  configureBackendMode("local");
  await settingsManager.initialize();
});

afterEach(async () => {
  setMessageQueueAdder(null);
  clearPendingMessages();
  clearCapturedToolExecutionContexts();
  clearExternalTools();
  clearModPermissions();
  await settingsManager.reset();
  configureBackendMode(originalMode);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalLocalDir === undefined)
    delete process.env.LETTA_LOCAL_BACKEND_DIR;
  else process.env.LETTA_LOCAL_BACKEND_DIR = originalLocalDir;
  if (originalLocalFlag === undefined)
    delete process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL;
  else process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL = originalLocalFlag;
  rmSync(home, { recursive: true, force: true });
});

async function run(
  code: string,
  mode: "unrestricted" | "strict" = "unrestricted",
  signal?: AbortSignal,
  conversationId = "default",
  background: {
    run_in_background?: boolean;
    foregroundYieldMs?: number;
    yield_time_ms?: number;
    max_output_chars?: number;
  } = {},
  extraTools: string[] = [],
  actingUserId?: string,
  requestScriptApproval?: RequestScriptApproval,
) {
  const { preparedToolContext } =
    await prepareToolExecutionContextForResolvedTarget({
      toolsetPreference: "letta",
      clientToolAllowlist: [
        "CodeMode",
        ...extraTools,
        "Read",
        "Write",
        "Agent",
        "Handoff",
        "SendAgentMessage",
        "AskUserQuestion",
        "Workflow",
        "fetch_thread",
      ],
      workingDirectory: home,
      permissionModeState: { mode },
      runtimeContext: {
        agentId,
        conversationId,
        actingUserId,
        workingDirectory: home,
        requestScriptApproval,
      },
    });
  return runWithRuntimeContext(
    {
      agentId,
      conversationId,
      actingUserId,
      workingDirectory: home,
      toolContextId: preparedToolContext.contextId,
    },
    () =>
      executeTool(
        "CodeMode",
        { code, args: { path: join(home, "input.txt") }, ...background },
        {
          toolContextId: preparedToolContext.contextId,
          signal,
        },
      ),
  );
}

test.each([
  ["anthropic/claude-sonnet-4-6", "Bash"],
  ["openai/gpt-5.3-codex", "exec_command"],
] as const)(
  "%s exposes control tools and runs sh through its scoped shell",
  async (modelIdentifier, shell) => {
    const { preparedToolContext } =
      await prepareToolExecutionContextForResolvedTarget({
        modelIdentifier,
        toolsetPreference: "codemode",
        workingDirectory: home,
        permissionModeState: { mode: "unrestricted" },
        runtimeContext: { agentId, conversationId: "default" },
      });
    const names = preparedToolContext.clientTools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "CodeMode",
        "CodeModeWait",
        "Workflow",
        "TaskStop",
        "Handoff",
        "Agent",
        "SendAgentMessage",
        "Wake",
        "Monitor",
        "WatchPR",
      ]),
    );
    expect(names).not.toContain(shell);

    const result = await runWithRuntimeContext(
      { toolContextId: preparedToolContext.contextId },
      () =>
        executeTool(
          "CodeMode",
          {
            code: `return [await sh("printf codemode-ok"), await sh\`printf tagged-\${"ok"}\`];`,
          },
          { toolContextId: preparedToolContext.contextId },
        ),
    );
    expect(result.status).toBe("success");
    expect(result.toolReturn).toContain("codemode-ok");
    expect(result.toolReturn).toContain("tagged-ok");
  },
);

test("excluded client tools stay out of the active registry and nested scripts", async () => {
  const original = process.env.LETTA_EXCLUDED_CLIENT_TOOLS;
  process.env.LETTA_EXCLUDED_CLIENT_TOOLS = "SetWorkingDirectory, TaskGet";
  try {
    const result = await run(
      `const names = (await listTools()).map(tool => tool.name);
       return ["Bash", "SetWorkingDirectory", "TaskGet"].map(name =>
         [name, names.includes(name), typeof tools[name]]);`,
      "unrestricted",
      undefined,
      "default",
      {},
      ["Bash", "SetWorkingDirectory", "TaskGet"],
    );
    expect(result.status).toBe("success");
    expect(JSON.parse(result.toolReturn as string).result).toEqual([
      ["Bash", true, "function"],
      ["SetWorkingDirectory", false, "undefined"],
      ["TaskGet", false, "undefined"],
    ]);
  } finally {
    if (original === undefined) delete process.env.LETTA_EXCLUDED_CLIENT_TOOLS;
    else process.env.LETTA_EXCLUDED_CLIENT_TOOLS = original;
  }
});

test("nested shells count only the calling conversation toward its process limit", async () => {
  const ids: string[] = [];
  function seed(conversationId: string, count: number) {
    for (let i = 0; i < count; i++) {
      const id = `code-mode-capacity-${conversationId}-${i}`;
      ids.push(id);
      backgroundProcesses.set(id, {
        process: { kill: () => true },
        command: "sleep",
        status: "running",
        exitCode: null,
        runtimeScope: { agentId, conversationId },
      });
    }
  }

  const runShell = () =>
    run(
      'return [await sh("printf first"), await tools.Bash({ command: "printf second" })];',
      "unrestricted",
      undefined,
      "caller",
      {},
      ["Bash"],
    );
  try {
    seed("other", 32);
    const allowed = await runShell();
    expect(allowed.toolReturn).toContain("first");
    expect(allowed.toolReturn).toContain("second");
    expect(allowed.status).toBe("success");

    seed("caller", 31);
    const blocked = await runShell();
    expect(blocked.status).toBe("error");
    expect(blocked.toolReturn).toContain("(32/32)");
  } finally {
    for (const id of ids) backgroundProcesses.delete(id);
  }
});

test("a successful Bash call returns its text directly to the script", async () => {
  const result = await run(
    'return await tools.Bash({ command: "printf plain-output" });',
    "unrestricted",
    undefined,
    "default",
    {},
    ["Bash"],
  );
  expect(result.status).toBe("success");
  expect(JSON.parse(result.toolReturn as string).result).toBe("plain-output");
});

test("sh returns Bash exit failures as plain text and direct Bash calls still throw", async () => {
  const command =
    "bun -e 'process.stdout.write(`stdout`); process.stderr.write(`stderr`); process.exitCode = 1'";
  const result = await run(
    `
const output = await sh(${JSON.stringify(command)});
const direct = await Promise.allSettled([tools.Bash({ command: "exit 1" })]);
return [output, direct[0].status, direct[0].reason?.message];
`,
    "unrestricted",
    undefined,
    "default",
    {},
    ["Bash"],
  );
  expect(result.status).toBe("success");
  const [output, status, message] = JSON.parse(
    result.toolReturn as string,
  ).result;
  expect(output).toBe("Exit code: 1\nstdout\nstderr");
  expect(status).toBe("rejected");
  expect(message).toContain("Exit code: 1");
});

test("CodeMode masks restricted files in the worker and keeps scoped calls and session state", async () => {
  if (!(await requireOsSandboxBackend())) return;
  const previous = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = join(home, ".letta");
  try {
    const blocked = join(home, "private.txt");
    writeFileSync(blocked, "restricted");
    writeFileSync(join(home, "input.txt"), "visible");
    await updateFilePolicy([{ path: blocked, description: null }]);
    const result = await run(
      `
      const fs = console.log.constructor("return process")().getBuiltinModule("fs")
      const read = path => { try { return fs.readFileSync(path, "utf8") } catch { return "" } }
      const path = ${JSON.stringify(blocked)}
      const [allowed, denied] = await Promise.all([
        tools.Read({file_path:args.path}), tools.Read({file_path:path}).then(() => false, () => true)
      ])
      store("item", { text: await sh("printf shell-ok") })
      console.log("stored %s", load("item").text)
      return [read(path),read(args.path),allowed.includes("visible"),denied]
    `,
      "unrestricted",
      undefined,
      "default",
      {},
      ["Bash"],
    );
    expect(result.status, String(result.toolReturn)).toBe("success");
    expect(JSON.parse(String(result.toolReturn))).toEqual({
      result: ["", "visible", true, true],
      output: ["stored shell-ok"],
    });
    const next = await run('return load("item")');
    expect(JSON.parse(String(next.toolReturn)).result).toEqual({
      text: "shell-ok",
    });
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
  }
});

test("unrestricted sh still checks the organization command policy", async () => {
  const previous = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = join(home, ".letta");
  try {
    await updateCommandPolicy([{ command: "printf", description: null }]);
    const result = await run(
      'return await sh("printf unexpected");',
      "unrestricted",
      undefined,
      "default",
      {},
      ["Bash"],
    );
    expect(result.status).toBe("error");
    expect(result.toolReturn).toContain("denied");
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
  }
});

test("sh preserves Bash permission errors", async () => {
  const result = await run(
    'return await sh("printf unexpected");',
    "strict",
    undefined,
    "default",
    {},
    ["Bash"],
  );
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain("Bash needs approval");
});

test("only the originating conversation can observe or terminate a yielded script", async () => {
  const launch = await run(
    "console.log('started'); await sleep(60000); return tools.Write({file_path: args.path, content: 'late'});",
    "unrestricted",
    undefined,
    "conv-cell",
    { yield_time_ms: 0 },
  );
  const taskId = (launch.toolReturn as string).match(/task ID: (\S+)/)?.[1];
  expect(taskId).toStartWith("code_mode_");
  async function wait(conversationId: string, terminate: boolean) {
    const { preparedToolContext } =
      await prepareToolExecutionContextForResolvedTarget({
        toolsetPreference: "letta",
        workingDirectory: home,
        runtimeContext: { agentId, conversationId, actingUserId: "user-b" },
      });
    return executeTool(
      "CodeModeWait",
      { task_id: taskId, yield_time_ms: terminate ? 1000 : 0, terminate },
      { toolContextId: preparedToolContext.contextId },
    );
  }
  expect((await wait("conv-other", true)).status).toBe("error");
  expect((await wait("conv-cell", false)).toolReturn).toContain("started");
  expect((await wait("conv-cell", false)).toolReturn).not.toContain("started");
  expect((await wait("conv-cell", true)).toolReturn).toContain("stopped");
  expect(existsSync(join(home, "input.txt"))).toBe(false);
});

test("executes raw JavaScript from an approval and caps its return", async () => {
  const { preparedToolContext } =
    await prepareToolExecutionContextForResolvedTarget({
      toolsetPreference: "letta",
      workingDirectory: home,
      runtimeContext: { agentId, conversationId: "conv-raw" },
    });
  const result = await executeApprovalBatch(
    [
      {
        type: "approve",
        approval: {
          toolName: "CodeMode",
          toolCallId: "raw",
          toolArgs: "return `line one\nline two`;",
        },
      },
    ],
    undefined,
    { toolContextId: preparedToolContext.contextId },
  );
  expect(result[0]).toMatchObject({
    status: "success",
    tool_return: JSON.stringify({ result: "line one\nline two", output: [] }),
  });
  const capped = await run(
    "return 'x'.repeat(90000);",
    "unrestricted",
    undefined,
    "conv-raw",
    { max_output_chars: 50 },
  );
  expect(capped.toolReturn).toHaveLength(50);
});

test("a nested write waits for permission and uses the approved input", async () => {
  const observed: string[] = [];
  const result = await run(
    "return await tools.Write({file_path: args.path, content: 'original'});",
    "strict",
    undefined,
    "conv-approve",
    {},
    [],
    undefined,
    async ({ toolName, input }) => {
      expect(existsSync(join(home, "input.txt"))).toBe(false);
      observed.push(toolName);
      return {
        decision: "allow",
        updatedInput: { ...input, content: "approved" },
      };
    },
  );
  expect(result.status).toBe("success");
  expect(observed).toEqual(["Write"]);
  expect(readFileSync(join(home, "input.txt"), "utf8")).toBe("approved");
});

test("keeps stored data and state within a conversation while isolating bindings", async () => {
  const first = await run(
    'const local = 1; store("item", { count: local }); ',
    "unrestricted",
    undefined,
    "default",
    {},
    [],
    "user-a",
  );
  expect(first.status).toBe("success");

  const script = 'return [load("item") ?? null, typeof local];';
  const read = (conversationId: string) =>
    run(script, "unrestricted", undefined, conversationId, {}, [], "user-b");
  const retained = await read("default");
  const isolated = await read("conv-code-mode-other");
  expect(JSON.parse(retained.toolReturn as string).result).toEqual([
    { count: 1 },
    "undefined",
  ]);
  expect(JSON.parse(isolated.toolReturn as string).result).toEqual([
    null,
    "undefined",
  ]);
});

test("listener Code Mode keeps context and external tools direct and respects turn overrides", async () => {
  const { agent, conversationId } = await createLocalEphemeralConversation({
    model: "anthropic/claude-sonnet-4-6",
    systemPromptCustom: "listener toolset test",
  });
  const root = getScopedMemoryFilesystemRoot(agent.id);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "MEMORY.md"), "# Memory");
  registerExternalTools([
    { name: "fetch_thread", description: "Fetch a thread", parameters: {} },
  ]);
  const prepare = (
    base?: "none",
    sessionSource: "listen" | "headless" = "listen",
  ) =>
    runWithRuntimeContext({ sessionSource }, () =>
      prepareToolExecutionContextForScope({
        agentId: agent.id,
        conversationId,
        cachedAgent: agent,
        clientToolset: { base },
        workingDirectory: home,
        permissionModeState: { mode: "unrestricted" },
      }),
    );
  const previous = process.env.LETTA_LISTENER_CODE_MODE;
  process.env.LETTA_LISTENER_CODE_MODE = "1";
  try {
    const { preparedToolContext } = await prepare();
    const names = preparedToolContext.clientTools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "Memory",
        "Skill",
        "fetch_thread",
        "Handoff",
        "TaskCreate",
      ]),
    );
    expect(names).not.toContain("Bash");
    const toolContextId = preparedToolContext.contextId;
    const result = await runWithRuntimeContext({ toolContextId }, () =>
      executeTool(
        "CodeMode",
        { code: 'return await sh("printf listener-ok")' },
        { toolContextId },
      ),
    );
    expect(result.toolReturn).toContain("listener-ok");
    expect((await prepare("none")).preparedToolContext.loadedToolNames).toEqual(
      [],
    );
    expect(
      (await prepare(undefined, "headless")).preparedToolContext
        .loadedToolNames,
    ).toContain("Bash");
    delete process.env.LETTA_LISTENER_CODE_MODE;
    expect((await prepare()).preparedToolContext.loadedToolNames).toContain(
      "Bash",
    );
  } finally {
    if (previous === undefined) delete process.env.LETTA_LISTENER_CODE_MODE;
    else process.env.LETTA_LISTENER_CODE_MODE = previous;
  }
});

test("honors the requested toolset when preparing an agent turn", async () => {
  const model = "openai/gpt-5.3-codex";
  const { agent, conversationId } = await createLocalEphemeralConversation({
    model,
    systemPromptCustom: "headless toolset override test",
  });
  const prepared = await prepareHeadlessToolExecutionContext({
    agentId: agent.id,
    conversationId,
    cachedAgent: agent,
    toolsetPreference: "codemode",
  });

  try {
    expect(prepared.availableTools).toContain("CodeModeWait");
    expect(prepared.availableTools).not.toContain("exec_command");
    expect(prepared.preparedToolContext.toolset).toBe("codemode");
  } finally {
    releaseToolExecutionContext(
      prepared.preparedToolContext.preparedToolContext.contextId,
    );
  }
});

test("scripts can select the right MCP server by description and still inspect its schema", async () => {
  configureBackendMode("api");
  __testOverrideGetClient(async () => ({
    get: async (path: string) => {
      if (path.endsWith("/tools"))
        return [
          { id: "search", name: "search", description: "Find documents." },
        ];
      if (path.endsWith("/mcp-servers"))
        return [
          { id: "one", server_name: "docs", description: "Shared\naccount" },
          { id: "two", server_name: "other", description: null },
        ];
      return [];
    },
    post: async () => ({ serverName: "unused", tools: [], instructions: "" }),
    agents: { retrieve: async () => ({ tools: [] }) },
  }));
  try {
    const result = await run(`
const matches = (await listTools()).filter(t => t.description.includes("Shared account"));
return {matches, detail: await describeTool(matches[0].name), other: (await describeTool("mcp__other__search")).description};
`);
    expect(result.status).toBe("success");
    const match = {
      name: "mcp__docs__search",
      description: "Find documents.\n\nShared account",
    };
    expect(JSON.parse(result.toolReturn as string).result).toEqual({
      matches: [match],
      detail: { ...match, inputSchema: { type: "object", properties: {} } },
      other: "Find documents.",
    });
  } finally {
    __testOverrideGetClient(null);
  }
});

test("combines a real file read and MCP calls without Workflow metadata or model setup", async () => {
  writeFileSync(join(home, "input.txt"), "hello from a file");
  settingsManager.setMcpServers(agentId, [
    {
      name: "everything",
      transport: "stdio",
      command: process.execPath,
      args: [serverPath],
    },
  ]);
  const result = await run(`
const [source, echoed] = await Promise.all([
  tools.Read({ file_path: args.path }),
  tools.mcp__everything__echo({ message: 'hello from MCP' }),
]);
const second = await tools.mcp__everything__echo({ message: echoed });
const schema = await describeTool('mcp__everything__echo');
const names = (await listTools()).map(t => t.name);
console.log('combined', names.length > 0, { echoed });
return {
  file: source.includes('hello from a file'), echoed, second,
  schema: schema.inputSchema.required,
  read: names.includes('Read'), hidden: names.includes('CodeMode'),
  excluded: [typeof tools.CodeMode, typeof tools.Workflow, typeof tools.Bash],
  orchestration: [typeof agent, typeof decide],
};`);
  expect(result.status).toBe("success");
  expect(JSON.parse(result.toolReturn as string)).toEqual({
    result: {
      file: true,
      echoed: "Echo: hello from MCP",
      second: "Echo: Echo: hello from MCP",
      schema: ["message"],
      read: true,
      hidden: false,
      excluded: ["undefined", "undefined", "undefined"],
      orchestration: ["undefined", "function"],
    },
    output: ["combined true { echoed: 'Echo: hello from MCP' }"],
  });
}, 15000);

test.each(["everything", "everything_", "_"])(
  "parallel calls to %s do not start unrelated servers",
  async (name) => {
    settingsManager.setMcpServers(agentId, [
      {
        name,
        transport: "stdio",
        command: process.execPath,
        args: [serverPath],
      },
      {
        name: "unused",
        transport: "stdio",
        command: join(home, "must-not-start"),
      },
    ]);
    const result = await run(`
return await Promise.all(Array.from({ length: 36 }, (_, i) =>
  tools[${JSON.stringify(`mcp__${name}__echo`)}]({ message: String(i) })
));`);
    expect(result).toMatchObject({ status: "success" });
    expect(JSON.parse(result.toolReturn as string).result).toEqual(
      Array.from({ length: 36 }, (_, i) => `Echo: ${i}`),
    );
  },
  15000,
);

test("a scoped owning agent runs built-ins without a conversation lookup", async () => {
  const conversationId = "conv-not-stored";
  await expect(
    getBackend().retrieveConversation(conversationId),
  ).rejects.toThrow();
  writeFileSync(join(home, "input.txt"), "offline read");
  const result = await run(
    "return await tools.Read({ file_path: args.path });",
    "unrestricted",
    undefined,
    conversationId,
  );
  expect(result.status).toBe("success");
  expect(JSON.parse(result.toolReturn as string).result).toContain(
    "offline read",
  );
});

test("process.env has the Bash environment and agent secrets, and returned secrets are redacted", async () => {
  const token = "script-env-secret-value-0123456789";
  __testSeedSecretsCache(agentId, { DEMO_TOKEN: token });
  try {
    const result = await run(
      "return { agent: process.env.AGENT_ID, matches: process.env.DEMO_TOKEN === args.expected, token: process.env.DEMO_TOKEN, exit: typeof process.exit };".replace(
        "args.expected",
        JSON.stringify(token),
      ),
    );
    expect(result.status).toBe("success");
    const text = result.toolReturn as string;
    expect(text).not.toContain(token);
    expect(JSON.parse(text).result).toEqual({
      agent: agentId,
      matches: true,
      token: "DEMO_TOKEN=<REDACTED>",
      exit: "undefined",
    });
  } finally {
    clearSecretsCache(agentId);
  }
});

test("strict-mode nested calls need approval and do not write", async () => {
  const result = await run(
    `return await tools.Write({ file_path: args.path, content: 'no' });`,
    "strict",
  );
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain("needs approval");
  expect(existsSync(join(home, "input.txt"))).toBe(false);
});

test("explicit deny rules block nested calls even in unrestricted mode", async () => {
  settingsManager.updateSettings({ trustedWorkspaces: [workspaceKey(home)] });
  mkdirSync(join(home, ".letta"), { recursive: true });
  writeFileSync(
    join(home, ".letta", "settings.local.json"),
    JSON.stringify({ permissions: { deny: ["Write"] } }),
  );
  const result = await run(
    `return await tools.Write({ file_path: args.path, content: 'no' });`,
  );
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain("denied by permission rules");
  expect(existsSync(join(home, "input.txt"))).toBe(false);
});

test("an aborted invocation does not launch nested writes", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await run(
    `return await tools.Write({ file_path: args.path, content: 'no' });`,
    "unrestricted",
    controller.signal,
  );
  expect(result).toMatchObject({
    status: "error",
    toolReturn: "Interrupted by user",
  });
  expect(existsSync(join(home, "input.txt"))).toBe(false);
});

test("approval-required harness tools fail closed without invoking the transport", async () => {
  let called = false;
  registerExternalTools([
    { name: "fetch_thread", description: "Fetch a thread", parameters: {} },
  ]);
  setExternalToolExecutor(async () => {
    called = true;
    return { content: [], isError: false };
  });
  const result = await run("return await tools.fetch_thread({});", "strict");
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain("needs approval");
  expect(called).toBe(false);
});

test("nested calls use the captured turn's approval permission overlays", async () => {
  const calls: unknown[] = [];
  registerExternalTools([
    { name: "fetch_thread", description: "Fetch a thread", parameters: {} },
  ]);
  setExternalToolExecutor(async () => {
    calls.push("executed");
    return { content: [], isError: false };
  });
  registerModPermission({
    id: "script-turn-gate",
    description: "Block this conversation",
    path: join(home, "gate.ts"),
    owner: {
      id: "global:script-turn-gate",
      path: join(home, "gate.ts"),
      scope: "global",
      generation: 1,
    },
    activationSignal: new AbortController().signal,
    check(event) {
      if (
        event.phase === "approval" &&
        event.toolName === "fetch_thread" &&
        event.conversationId === "conv-gated-script"
      ) {
        return { decision: "deny", reason: "Conversation gate" };
      }
      return undefined;
    },
  });
  const result = await run(
    "return await tools.fetch_thread({});",
    "unrestricted",
    undefined,
    "conv-gated-script",
  );
  expect(result.status).toBe("error");
  expect(result.toolReturn).toContain("denied by permission rules");
  expect(calls).toEqual([]);
});

test("parallel harness calls receive distinct manager tool-call IDs", async () => {
  const ids: string[] = [];
  registerExternalTools([
    { name: "fetch_thread", description: "Fetch a thread", parameters: {} },
  ]);
  setExternalToolExecutor(async (id, _name, input) => {
    ids.push(id);
    return {
      content: [{ type: "text", text: String(input.thread) }],
      isError: false,
    };
  });
  const result = await run(
    `return await Promise.all(Array.from({length: 20}, (_, thread) => tools.fetch_thread({thread})));`,
  );
  expect(result.status).toBe("success");
  expect(JSON.parse(result.toolReturn as string).result).toEqual(
    Array.from({ length: 20 }, (_, i) => String(i)),
  );
  expect(ids).toHaveLength(20);
  expect(new Set(ids).size).toBe(20);
});
