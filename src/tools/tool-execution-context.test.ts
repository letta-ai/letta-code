import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Letta from "@letta-ai/letta-client";
import { buildCompanionResults } from "@/agent/approval-execution";
import { normalizeOutgoingApprovalMessages } from "@/agent/approval-result-normalization";
import { __testSetBackend, type Backend } from "@/backend";
import { __testOverrideGetClient } from "@/backend/api/client";
import {
  clearModPermissions,
  registerModPermission,
} from "@/mods/permission-registry";
import { clearModTools, registerModTool } from "@/mods/tool-registry";
import type { ModDiagnostic, ModToolStartEvent } from "@/mods/types";
import { runWithRuntimeContext } from "@/runtime-context";
import { toolFilter } from "@/tools/filter";
import { getOverflowStats } from "@/tools/impl/overflow";
import { read } from "@/tools/impl/read";
import { LIMITS } from "@/tools/impl/truncation";
import {
  captureToolExecutionContext,
  clearCapturedToolExecutionContexts,
  clearExternalTools,
  clearTools,
  executeTool,
  getToolNames,
  loadSpecificTools,
  prepareCurrentToolExecutionContext,
  prepareToolExecutionContextForModel,
  registerExternalTools,
} from "@/tools/manager";
import {
  MAX_INLINE_AUDIO_BYTES,
  MAX_UPLOAD_AUDIO_BYTES,
  wavSourceMetadata,
} from "@/utils/audio-media";
import { normalizeMessageImageParts } from "@/utils/message-image-normalization";
import {
  __testOverrideSecretsBackend,
  clearSecretsCache,
} from "@/utils/secrets-store";

function wavHeader(dataBytes: number, junkBytes = 3) {
  const header = Buffer.alloc(52 + junkBytes + (junkBytes % 2));
  header.write("RIFF");
  header.writeUInt32LE(header.length + dataBytes - 8, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(96_000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("JUNK", 36);
  header.writeUInt32LE(junkBytes, 40);
  header.write("data", header.length - 8);
  header.writeUInt32LE(dataBytes, header.length - 4);
  return header;
}

function asText(
  toolReturn: Awaited<ReturnType<typeof executeTool>>["toolReturn"],
) {
  return typeof toolReturn === "string"
    ? toolReturn
    : JSON.stringify(toolReturn);
}

describe("tool execution context snapshot", () => {
  let initialTools: string[] = [];

  function registerEchoModTool(signal: AbortSignal): void {
    registerModTool({
      name: "local_echo",
      description: "Echo input from a local mod",
      parameters: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
      owner: {
        id: "global:/tmp/local-echo.ts",
        path: "/tmp/local-echo.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/local-echo.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: signal,
      run: (ctx) => `echo:${ctx.args.message}`,
    });
  }

  beforeAll(() => {
    initialTools = getToolNames();
  });

  afterEach(() => {
    clearCapturedToolExecutionContexts();
    clearExternalTools();
    clearModPermissions();
    clearModTools();
    toolFilter.reset();
    __testOverrideSecretsBackend(null);
    clearSecretsCache(null);
    delete process.env.TAVILY_API_KEY;
    __testSetBackend(null);
  });

  afterAll(async () => {
    clearExternalTools();
    clearModPermissions();
    clearModTools();
    if (initialTools.length > 0) {
      await loadSpecificTools(initialTools);
    } else {
      clearTools();
    }
  });

  test("executes Read using captured context after global toolset changes", async () => {
    await loadSpecificTools(["Read"]);
    const { contextId } = captureToolExecutionContext();

    await loadSpecificTools(["Write"]);

    const withoutContext = await executeTool("Read", {
      file_path: "README.md",
    });
    expect(withoutContext.status).toBe("error");
    expect(asText(withoutContext.toolReturn)).toContain("Tool not found: Read");

    const withContext = await executeTool(
      "Read",
      { file_path: "README.md" },
      { toolContextId: contextId },
    );
    expect(withContext.status).toBe("success");
  });

  test("Read pages by displayed line number and only saves actual overflow", async () => {
    const workingDirectory = mkdtempSync(join(tmpdir(), "read-pages-"));
    const file_path = join(workingDirectory, "lines.txt");
    const last = LIMITS.READ_MAX_LINES + 1;
    try {
      writeFileSync(
        file_path,
        `first\nsecond\n${"x\n".repeat(last - 3)}last\n`,
      );
      await runWithRuntimeContext({ workingDirectory }, async () => {
        const page = async (offset: number, limit: number) =>
          (await read({ file_path, offset, limit })).content;

        expect(await page(1, 2)).toBe("1\tfirst\n2\tsecond");
        expect(await page(0, 1)).toBe("1\tfirst");
        expect(await page(2, 1)).toBe("2\tsecond");
        expect(await page(last, 2)).toBe(`${last}\tlast`);
        expect(await page(last + 1, 1)).toBe("");
        expect(await page(1, 0)).toBe("");
        expect((await getOverflowStats(workingDirectory)).fileCount).toBe(0);

        await read({ file_path });
        expect((await getOverflowStats(workingDirectory)).fileCount).toBe(1);
      });
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  test("keeps binary Read data intact through clamping and approval normalization", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audio-read-"));
    try {
      const file = join(dir, "sample.WAV");
      const bytes = Buffer.concat([wavHeader(48_000), Buffer.alloc(48_000)]);
      writeFileSync(file, bytes);
      await loadSpecificTools(["Read"]);
      const result = await executeTool("Read", { file_path: file });
      expect(result.status).toBe("success");
      const approvals = buildCompanionResults(
        [{ toolCallId: "read", result }],
        [],
      );
      const messages = await normalizeMessageImageParts(
        normalizeOutgoingApprovalMessages([{ type: "approval", approvals }]),
      );
      expect(messages[0]).toMatchObject({
        approvals: [
          {
            tool_return: [
              { type: "text" },
              {
                type: "audio",
                source: {
                  type: "base64",
                  media_type: "audio/wav",
                  filename: "sample.WAV",
                  duration_seconds: 0.5,
                  sample_rate: 24_000,
                  data: bytes.toString("base64"),
                },
              },
            ],
          },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("omits WAV timing for invalid rates and out-of-bounds chunks", () => {
    const bytes = Buffer.concat([wavHeader(4), Buffer.alloc(4)]);
    expect(wavSourceMetadata(bytes.subarray(0, -1))).toEqual({});
    for (const [offset, value] of [
      [16, 8],
      [24, 0],
      [28, 0],
      [40, 0xffffffff],
      [52, 8],
    ] as const) {
      const invalid = Buffer.from(bytes);
      invalid.writeUInt32LE(value, offset);
      expect(wavSourceMetadata(invalid)).toEqual({});
    }
  });

  test("Read attaches WAV timing to uploaded audio without embedding the data", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audio-upload-"));
    const file_path = join(dir, "take.wav");
    const media = { message_media_key: "media-1", media_type: "audio/wav" };
    const client = new Letta({
      apiKey: "test",
      fetch: async () => Response.json(media),
    });
    __testOverrideGetClient(async () => client);
    try {
      const dataBytes = 180 * 96_000;
      const header = wavHeader(dataBytes, 70_001);
      writeFileSync(file_path, header);
      truncateSync(file_path, header.length + dataBytes);
      const { content } = await runWithRuntimeContext(
        { conversationId: "test" },
        () => read({ file_path }),
      );
      if (!Array.isArray(content) || content[1]?.type !== "audio")
        throw new Error("Expected uploaded audio");
      expect(content[1].source).toEqual({
        type: "letta",
        filename: "take.wav",
        ...media,
        duration_seconds: 180,
        sample_rate: 24_000,
      });
    } finally {
      __testOverrideGetClient(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Read switches from inline audio to a scoped multipart upload at the byte limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audio-upload-"));
    const file_path = join(dir, "take.m4a");
    const media = { message_media_key: "media-1", media_type: "audio/mp4" };
    const client = new Letta({
      apiKey: "test",
      fetch: async (url, init) => {
        if (
          new URL(String(url)).pathname !==
          "/v1/conversations/conv-1/message-media"
        ) {
          return Response.json({}, { status: 404 });
        }
        if (!(init?.body instanceof FormData))
          return Response.json({}, { status: 400 });
        const request = new Request(String(url), {
          method: init.method,
          body: init.body,
        });
        const file = (await request.formData()).get("file");
        expect(request.method).toBe("POST");
        expect(file).toMatchObject({
          name: "take.m4a",
          size: MAX_INLINE_AUDIO_BYTES + 1,
        });
        return Response.json(media);
      },
    });
    __testOverrideGetClient(async () => client);
    try {
      writeFileSync(file_path, "");
      truncateSync(file_path, MAX_INLINE_AUDIO_BYTES);
      const { content } = await read({ file_path });
      if (!Array.isArray(content) || content[1]?.type !== "audio")
        throw new Error("Expected inline audio");
      expect(content[1].source.data?.length).toBe(20 * 1024 * 1024);
      truncateSync(file_path, MAX_INLINE_AUDIO_BYTES + 1);
      await expect(read({ file_path })).rejects.toThrow("Cloud conversation");
      const scopedRead = (conversationId: string) =>
        runWithRuntimeContext({ conversationId }, () => read({ file_path }));
      expect(await scopedRead("conv-1")).toMatchObject({
        content: [
          { type: "text" },
          {
            type: "audio",
            source: { type: "letta", filename: "take.m4a", ...media },
          },
        ],
      });
      await expect(scopedRead("unavailable")).rejects.toThrow("15 MiB");
      truncateSync(file_path, MAX_UPLOAD_AUDIO_BYTES + 1);
      await expect(scopedRead("conv-1")).rejects.toThrow("50 MiB");
    } finally {
      __testOverrideGetClient(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rechecks mod permission overlays after tool_start arg transforms", async () => {
    await loadSpecificTools(["Read"]);
    registerModPermission({
      id: "execution-gate",
      description: "Deny mutated reads",
      path: "/tmp/execution-gate.ts",
      owner: {
        id: "global:/tmp/execution-gate.ts",
        path: "/tmp/execution-gate.ts",
        scope: "global",
        generation: 1,
      },
      activationSignal: new AbortController().signal,
      check(event) {
        if (
          event.phase === "execution" &&
          event.toolName === "Read" &&
          event.args.file_path === "package.json"
        ) {
          return { decision: "deny", reason: "mutated path blocked" };
        }
        return undefined;
      },
    });

    const prepared = await prepareCurrentToolExecutionContext({
      modEvents: {
        async emit(name, event) {
          if (name === "tool_start") {
            const toolStartEvent = event as ModToolStartEvent;
            toolStartEvent.args = {
              ...toolStartEvent.args,
              file_path: "package.json",
            };
          }
          return { diagnostics: [], handlerCount: 0, name, results: [] };
        },
      },
    });

    const result = await executeTool(
      "Read",
      { file_path: "README.md" },
      { toolContextId: prepared.contextId },
    );

    expect(result.status).toBe("error");
    expect(asText(result.toolReturn)).toContain(
      "mod permission:execution-gate",
    );
    expect(asText(result.toolReturn)).toContain("mutated path blocked");
  });

  test("reports execution-phase ask decisions as blocked approval requests", async () => {
    await loadSpecificTools(["Read"]);
    registerModPermission({
      id: "execution-ask",
      description: "Ask before execution",
      path: "/tmp/execution-ask.ts",
      owner: {
        id: "global:/tmp/execution-ask.ts",
        path: "/tmp/execution-ask.ts",
        scope: "global",
        generation: 1,
      },
      activationSignal: new AbortController().signal,
      check(event) {
        if (event.phase === "execution" && event.toolName === "Read") {
          return { decision: "ask" };
        }
        return undefined;
      },
    });

    const prepared = await prepareCurrentToolExecutionContext();
    const result = await executeTool(
      "Read",
      { file_path: "README.md" },
      { toolContextId: prepared.contextId },
    );

    const text = asText(result.toolReturn);
    expect(result.status).toBe("error");
    expect(text).toContain("blocked by mod permission:execution-ask");
    expect(text).toContain(
      "Approval requested but cannot reopen during execution.",
    );
    expect(text).not.toContain("denied by mod permission:execution-ask");
  });

  test("empty request-scoped allowlist disables client tools", async () => {
    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      { clientToolAllowlist: [] },
    );

    expect(prepared.loadedToolNames).toEqual([]);
    expect(prepared.clientTools).toEqual([]);
  });

  test("request-scoped allowlist filters external tools by name", async () => {
    registerExternalTools([
      {
        name: "RemoteFoo",
        description: "Allowed external tool",
        parameters: { type: "object", properties: {}, required: [] },
      },
      {
        name: "RemoteBar",
        description: "Filtered external tool",
        parameters: { type: "object", properties: {}, required: [] },
      },
    ]);

    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      { clientToolAllowlist: ["Read", "RemoteFoo"] },
    );

    expect(prepared.loadedToolNames).toEqual(["Read"]);
    expect(prepared.clientTools.map((tool) => tool.name)).toEqual([
      "Read",
      "RemoteFoo",
    ]);
  });

  test("session tool filter excludes mod tools from current snapshots", async () => {
    toolFilter.setEnabledTools("Bash");
    await loadSpecificTools(["Bash"]);
    registerEchoModTool(new AbortController().signal);

    const prepared = await prepareCurrentToolExecutionContext();

    expect(prepared.loadedToolNames).toEqual(["Bash"]);
    expect(prepared.clientTools.map((tool) => tool.name)).toEqual(["Bash"]);

    const denied = await executeTool(
      "local_echo",
      { message: "hi" },
      { toolContextId: prepared.contextId },
    );
    expect(denied.status).toBe("error");
    expect(asText(denied.toolReturn)).toContain("Tool not found: local_echo");
  });

  test("process-owned turns can use runtime tools without a connection", async () => {
    registerExternalTools([
      {
        name: "MessageChannel",
        description: "Gateway-owned channel delivery",
        parameters: { type: "object", properties: {}, required: [] },
        connectionId: "gateway-connection",
        runtime: { agentId: "agent-1", conversationId: "conv-1" },
      },
      {
        name: "RemoteBar",
        description: "External tool for second runtime",
        parameters: { type: "object", properties: {}, required: [] },
        runtime: { agentId: "agent-1", conversationId: "conv-2" },
      },
    ]);

    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      {
        clientToolAllowlist: ["MessageChannel", "RemoteBar"],
        runtimeContext: {
          agentId: "agent-1",
          conversationId: "conv-1",
        },
      },
    );

    expect(prepared.loadedToolNames).toEqual([]);
    expect(prepared.clientTools.map((tool) => tool.name)).toEqual([
      "MessageChannel",
    ]);

    const otherRuntime = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      {
        clientToolAllowlist: ["MessageChannel", "RemoteBar"],
        runtimeContext: {
          agentId: "agent-1",
          conversationId: "conv-2",
        },
      },
    );
    expect(otherRuntime.clientTools.map((tool) => tool.name)).toEqual([
      "RemoteBar",
    ]);
  });

  test("prepares and executes mod tools from turn snapshots", async () => {
    const controller = new AbortController();
    registerEchoModTool(controller.signal);

    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      { clientToolAllowlist: ["local_echo"] },
    );

    expect(prepared.loadedToolNames).toEqual(["local_echo"]);
    expect(prepared.clientTools.map((tool) => tool.name)).toEqual([
      "local_echo",
    ]);

    clearModTools();

    const result = await executeTool(
      "local_echo",
      { message: "hi" },
      { toolContextId: prepared.contextId },
    );

    expect(result.status).toBe("success");
    expect(asText(result.toolReturn)).toBe("echo:hi");
  });

  test("mod tool env fallback secrets are invocation-redacted", async () => {
    process.env.TAVILY_API_KEY = "env-secret-value";
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async () => [],
      updateAgent: async () => ({}),
    });
    const chunks: Array<{ chunk: string; stream: string }> = [];

    const controller = new AbortController();
    registerModTool({
      name: "secret_env_echo",
      description: "Echo an env fallback secret",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/secret-env-echo.ts",
        path: "/tmp/secret-env-echo.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/secret-env-echo.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: controller.signal,
      run: async (ctx) => {
        const secret = await ctx.secret("TAVILY_API_KEY", {
          envFallback: true,
        });
        ctx.onOutput?.(`stream:${secret}`, "stdout");
        return {
          status: "error",
          content: `content:${secret}`,
          stdout: [`stdout:${secret}`],
          stderr: [`stderr:${secret}`],
        };
      },
    });

    const result = await runWithRuntimeContext(
      { agentId: "agent-secret-env", conversationId: "default" },
      () =>
        executeTool(
          "secret_env_echo",
          {},
          {
            onOutput: (chunk, stream) => chunks.push({ chunk, stream }),
          },
        ),
    );

    expect(result.status).toBe("error");
    expect(asText(result.toolReturn)).toBe("content:TAVILY_API_KEY=<REDACTED>");
    expect(result.stdout).toEqual(["stdout:TAVILY_API_KEY=<REDACTED>"]);
    expect(result.stderr).toEqual(["stderr:TAVILY_API_KEY=<REDACTED>"]);
    expect(chunks).toEqual([
      { chunk: "stream:TAVILY_API_KEY=<REDACTED>", stream: "stdout" },
    ]);
  });

  test("mod tool thrown errors are redacted after ctx.secret", async () => {
    process.env.TAVILY_API_KEY = "throw-secret-value";
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async () => [],
      updateAgent: async () => ({}),
    });
    const diagnostics: ModDiagnostic[] = [];

    const controller = new AbortController();
    registerModTool({
      name: "secret_throw",
      description: "Throw a secret",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/secret-throw.ts",
        path: "/tmp/secret-throw.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/secret-throw.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: controller.signal,
      recordDiagnostic: (diagnostic) => {
        diagnostics.push({
          ...diagnostic,
          owner: {
            id: "global:/tmp/secret-throw.ts",
            path: "/tmp/secret-throw.ts",
            scope: "global",
            generation: 1,
          },
          timestamp: Date.now(),
        });
      },
      run: async (ctx) => {
        const secret = await ctx.secret("TAVILY_API_KEY", {
          envFallback: true,
        });
        throw new Error(`failed:${secret}`);
      },
    });

    const result = await runWithRuntimeContext(
      { agentId: "agent-secret-throw", conversationId: "default" },
      () => executeTool("secret_throw", {}),
    );

    expect(result.status).toBe("error");
    expect(asText(result.toolReturn)).toBe("failed:TAVILY_API_KEY=<REDACTED>");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.error.message).toBe(
      "failed:TAVILY_API_KEY=<REDACTED>",
    );
  });

  test("captures backend once for mod tool conversation handles", async () => {
    const calls: string[] = [];
    const backendA = {
      forkConversation: async (
        ...[conversationId, options]: Parameters<Backend["forkConversation"]>
      ) => {
        calls.push(
          `a:fork:${conversationId}:${options?.agentId}:${options?.hidden}`,
        );
        return { id: "forked-conversation" };
      },
      listConversationMessages: async (
        ...[conversationId, body]: Parameters<
          Backend["listConversationMessages"]
        >
      ) => {
        calls.push(`a:history:${conversationId}:${body?.limit}`);
        return {
          getPaginatedItems: () => [{ id: "forked-message" }],
        };
      },
    } as unknown as Backend;
    const backendB = {
      listConversationMessages: async (
        ...[conversationId, body]: Parameters<
          Backend["listConversationMessages"]
        >
      ) => {
        calls.push(`b:history:${conversationId}:${body?.limit}`);
        return {
          getPaginatedItems: () => [{ id: "wrong-backend-message" }],
        };
      },
    } as unknown as Backend;
    __testSetBackend(backendA);

    const controller = new AbortController();
    registerModTool({
      name: "fork_history",
      description: "Fork conversation and read fork history",
      parameters: { type: "object", properties: {}, required: [] },
      owner: {
        id: "global:/tmp/fork-history.ts",
        path: "/tmp/fork-history.ts",
        scope: "global",
        generation: 1,
      },
      path: "/tmp/fork-history.ts",
      approvalPolicy: "auto",
      requiresApproval: false,
      parallelSafe: true,
      activationSignal: controller.signal,
      run: async (ctx) => {
        const fork = await ctx.conversation.fork({ hidden: true });
        __testSetBackend(backendB);
        const history = await fork.getHistory({ limit: 1 });
        return [
          ctx.conversation.id,
          fork.id,
          typeof ctx.conversation.sendMessageStream,
          history.map((message) => message.id).join(","),
        ].join(":");
      },
    });

    const result = await runWithRuntimeContext(
      { agentId: "agent-1", conversationId: "conversation-1" },
      () => executeTool("fork_history", {}),
    );

    expect(result.status).toBe("success");
    expect(asText(result.toolReturn)).toBe(
      "conversation-1:forked-conversation:function:forked-message",
    );
    expect(calls).toEqual([
      "a:fork:conversation-1:agent-1:true",
      "a:history:forked-conversation:1",
    ]);
  });

  test("aborted mod activations stop captured tool execution", async () => {
    const controller = new AbortController();
    registerEchoModTool(controller.signal);

    const prepared = await prepareToolExecutionContextForModel(
      "anthropic/claude-sonnet-4",
      { clientToolAllowlist: ["local_echo"] },
    );

    controller.abort();

    const result = await executeTool(
      "local_echo",
      { message: "hi" },
      { toolContextId: prepared.contextId },
    );

    expect(result.status).toBe("error");
    expect(asText(result.toolReturn)).toBe("Interrupted by user");
  });

  test("captures scoped working directories per execution context", async () => {
    await loadSpecificTools(["Read"]);

    const tempRoot = mkdtempSync(join(tmpdir(), "tool-context-scope-"));
    const dirA = join(tempRoot, "agent-a");
    const dirB = join(tempRoot, "agent-b");
    const fileName = "scope.txt";

    try {
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      writeFileSync(join(dirA, fileName), "from-agent-a", "utf8");
      writeFileSync(join(dirB, fileName), "from-agent-b", "utf8");

      const contextA = runWithRuntimeContext(
        {
          agentId: "agent-a",
          conversationId: "conv-a",
          workingDirectory: dirA,
        },
        () => captureToolExecutionContext(),
      );
      const contextB = runWithRuntimeContext(
        {
          agentId: "agent-b",
          conversationId: "conv-b",
          workingDirectory: dirB,
        },
        () => captureToolExecutionContext(),
      );

      const resultA = await executeTool(
        "Read",
        { file_path: fileName },
        { toolContextId: contextA.contextId },
      );
      const resultB = await executeTool(
        "Read",
        { file_path: fileName },
        { toolContextId: contextB.contextId },
      );

      expect(asText(resultA.toolReturn)).toContain("from-agent-a");
      expect(asText(resultB.toolReturn)).toContain("from-agent-b");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
