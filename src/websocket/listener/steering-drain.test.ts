import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { resetMcpOriginatorAuthority } from "@/agent/mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  setMcpOriginatorToken,
} from "@/agent/mcp-originator-tokens";
import { getBackend } from "@/backend";
import type { UnifiedMcpClient } from "@/backend/api/unified-mcp";
import {
  callAgentMcpTool,
  type McpSubcommandDependencies,
} from "@/cli/subcommands/mcp";
import { runWithRuntimeContext } from "@/runtime-context";
import { updateToolExecutionContextMcpOriginator } from "@/tools/execution-context-mcp-originator";
import {
  captureToolExecutionContext,
  getExecutionContextById,
  releaseToolExecutionContext,
} from "@/tools/manager";
import { resolveSecretEnvFromCommand } from "@/tools/secret-substitution";
import {
  __testOverrideSecretsBackend,
  __testSeedSecretsCache,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { enqueueInboundUserMessage } from "./inbound-queue";
import { createRuntime } from "./lifecycle";
import { getEffectiveMcpOriginatorId } from "./mcp-originator-scope";
import { handleApprovalStop } from "./turn-approval";
import { createTurnDurabilityOwnership } from "./turn-durability-ownership";
import { createQueuedTurnConsumer } from "./turn-finalizer";
import type { IncomingMessage } from "./types";

const TOKENS: Record<string, string> = {
  "run-A": "mst_a.secret-a",
  "run-B": "mst_b.secret-b",
  "run-C": "mst_c.secret-c",
};

const contextIds: string[] = [];
afterEach(() => {
  clearMcpOriginatorTokens();
  resetMcpOriginatorAuthority();
  for (const id of contextIds.splice(0)) releaseToolExecutionContext(id);
});

function input(content: string, superRunId?: string): IncomingMessage {
  return {
    type: "message",
    agentId: "agent-1",
    conversationId: "conv-1",
    ...(superRunId
      ? { mcpOriginatorSuperRunId: superRunId, mcpOriginatorTokenPresent: true }
      : {}),
    messages: [{ role: "user", content }],
  };
}

async function runToolReturnContinuation(
  original: IncomingMessage,
  queued: IncomingMessage[],
  stream?: ReadableStream,
) {
  for (const [runId, token] of Object.entries(TOKENS)) {
    setMcpOriginatorToken(runId, token);
  }
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-1",
    "conv-1",
  );
  const lease = runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: process.cwd(),
  });
  const { contextId } = captureToolExecutionContext(process.cwd());
  contextIds.push(contextId);
  updateToolExecutionContextMcpOriginator(
    contextId,
    getEffectiveMcpOriginatorId(original) ?? null,
  );
  const ownership = createTurnDurabilityOwnership();
  ownership.recordInput(original);
  const modelRequests: unknown[] = [];
  const frames: string[] = [];
  const approval = { toolCallId: "call-1", toolName: "Bash", toolArgs: "{}" };

  const result = await handleApprovalStop({
    approvals: [approval],
    runtime,
    socket: {
      kind: "local",
      bufferedAmount: 0,
      isOpen: () => true,
      send: (payload: string) => {
        frames.push(payload);
      },
    },
    agentId: "agent-1",
    conversationId: "conv-1",
    turnWorkingDirectory: process.cwd(),
    turnPermissionModeState: { mode: "strict" },
    dequeuedBatchId: "original-batch",
    msgRunIds: [],
    turnInput: { messages: [] },
    pendingNormalizationInterruptedToolCallIds: [],
    turnToolContextId: contextId,
    turnLease: lease,
    ...createQueuedTurnConsumer({
      parkedInput: original,
      turnToolContextId: contextId,
      runtime,
      ownership,
      interruptedRevisionRef: { current: undefined },
      recoveryEvidenceWriter: () => "revision",
    }),
    processOwnedTurn: true,
    buildSendOptions: () => ({}) as never,
    dependencies: {
      classifyApprovals: async () => ({
        autoAllowed: [{ approval, parsedArgs: {}, context: null }],
        autoDenied: [],
        needsUserInput: [],
      }),
      executeApprovalBatch: async () => {
        for (const message of queued) {
          enqueueInboundUserMessage(runtime, message, undefined);
        }
        return [
          {
            type: "tool" as const,
            tool_call_id: "call-1",
            status: "success" as const,
            tool_return: "tool-result",
          },
        ];
      },
      ensureSecretsHydrated: async () => {},
      sendApprovalContinuation: async (_id: string, messages: unknown) => {
        modelRequests.push(messages);
        if (stream) return { kind: "stream", stream };
        return {
          kind: "terminal",
          drainResult: { stopReason: "end_turn", apiDurationMs: 0 },
        };
      },
    } as never,
  });
  if (stream) {
    expect(result).toMatchObject({ kind: "continue", stream });
  } else {
    expect(result.kind).toBe("terminal");
  }
  return { runtime, contextId, modelRequests, frames, lease };
}

test("debug mode returns the open approval stream without reading agent metadata", async () => {
  const previous = process.env.LETTA_DEBUG;
  const retrieve = spyOn(getBackend(), "retrieveAgent").mockRejectedValue(
    new Error("metadata unavailable"),
  );
  try {
    process.env.LETTA_DEBUG = "1";
    await runToolReturnContinuation(input("start"), [], new ReadableStream());
    expect(retrieve).not.toHaveBeenCalled();
  } finally {
    retrieve.mockRestore();
    if (previous === undefined) delete process.env.LETTA_DEBUG;
    else process.env.LETTA_DEBUG = previous;
  }
});

async function nextMcpCallHeaders(contextId: string) {
  const context = getExecutionContextById(contextId);
  if (!context) throw new Error("tool context was released");
  const sentHeaders: Array<Record<string, string> | undefined> = [];
  const client: UnifiedMcpClient = {
    get: async (path) =>
      path.endsWith("/mcp-servers")
        ? [
            {
              id: "mcp-1",
              server_name: "github",
              mcp_server_type: "streamable_http",
              server_url: "https://mcp.example.com/mcp",
            },
          ]
        : [
            {
              id: "tool-1",
              name: "mcp__github__create_issue",
              json_schema: { parameters: { type: "object" } },
            },
          ],
    post: async (_path, options) => {
      sentHeaders.push(options?.headers);
      return { status: "success", func_return: "ok" };
    },
  };
  const deps: McpSubcommandDependencies = {
    env: { LETTA_AGENT_ID: "agent-1" },
    initializeSettings: async () => {},
    isServerMcpAvailable: () => true,
    getLocalServers: () => [],
    getClient: async () => client,
  };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await runWithRuntimeContext(context.runtimeContext, () =>
      callAgentMcpTool("agent-1", "mcp__github__create_issue", {}, deps),
    );
  } finally {
    console.warn = originalWarn;
  }
  expect(sentHeaders).toHaveLength(1);
  return sentHeaders[0];
}

describe("steering drains queued inputs into the next model request", () => {
  for (const originalRun of [undefined, "run-A"] as const) {
    for (const queuedRun of [undefined, "run-A", "run-B"] as const) {
      test(`turn from ${originalRun ?? "no originator"}, queued input from ${queuedRun ?? "no originator"}`, async () => {
        const { runtime, contextId, modelRequests } =
          await runToolReturnContinuation(input("original", originalRun), [
            input("steer", queuedRun),
          ]);

        expect(modelRequests).toHaveLength(1);
        const request = JSON.stringify(modelRequests[0]);
        expect(request).toContain("tool-result");
        expect(request).toContain('"steer"');
        expect(runtime.queueRuntime.length).toBe(0);
        expect(runtime.queuedMessagesByItemId.size).toBe(0);

        const headers = await nextMcpCallHeaders(contextId);
        if (originalRun && originalRun === queuedRun) {
          expect(headers?.["x-letta-mcp-originator-token"]).toBe(
            TOKENS[originalRun],
          );
        } else {
          expect(headers).toBeUndefined();
        }
      });
    }
  }

  test("a queued secret update reaches the next shell in the same turn", async () => {
    __testSeedSecretsCache("agent-1", { TOKEN: "before" });
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async () => [{ key: "TOKEN", value: "after" }],
      updateAgent: async () => ({}),
    });
    try {
      await runToolReturnContinuation(input("original"), [
        input("Has the secret changed?"),
      ]);
      expect(await resolveSecretEnvFromCommand("$TOKEN", "agent-1")).toEqual({
        TOKEN: "before",
      });
      await runToolReturnContinuation(input("original"), [
        input("<system-reminder>Secret TOKEN was saved.</system-reminder>"),
      ]);
      expect(await resolveSecretEnvFromCommand("$TOKEN", "agent-1")).toEqual({
        TOKEN: "after",
      });
    } finally {
      clearSecretsCache("agent-1");
      __testOverrideSecretsBackend(null);
    }
  });

  test("a 5 MiB steering input joins the tool return without cancelling the active turn", async () => {
    const content = "s".repeat(5 * 1024 * 1024);
    const queued = input(content);
    queued.messages = [
      { role: "user", content, client_message_id: "large-steer" },
    ];
    const { frames, lease, modelRequests } = await runToolReturnContinuation(
      input("original"),
      [queued],
    );
    expect(lease.signal.aborted).toBe(false);
    expect(
      frames.some((frame) => frame.includes("Outbound capacity exceeded")),
    ).toBe(false);
    const echo = frames.find(
      (frame) => JSON.parse(frame).delta?.message_type === "user_message",
    );
    expect(JSON.parse(echo ?? "null")).toMatchObject({
      delta: { otid: "large-steer" },
    });
    expect(Buffer.byteLength(echo ?? "")).toBeLessThan(4 * 1024 * 1024);
    expect(modelRequests).toHaveLength(1);
    expect(JSON.stringify(modelRequests[0]).includes(content)).toBe(true);
  });

  test("inputs from several Super Runs all drain and the turn sends no token", async () => {
    const { runtime, contextId, modelRequests } =
      await runToolReturnContinuation(input("original", "run-A"), [
        input("steer-B", "run-B"),
        input("steer-none"),
        input("steer-C", "run-C"),
      ]);

    expect(modelRequests).toHaveLength(1);
    const request = JSON.stringify(modelRequests[0]);
    for (const content of ["steer-B", "steer-none", "steer-C"]) {
      expect(request).toContain(`"${content}"`);
    }
    expect(runtime.queueRuntime.length).toBe(0);
    expect(await nextMcpCallHeaders(contextId)).toBeUndefined();
  });
});
