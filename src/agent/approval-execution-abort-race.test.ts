import { afterEach, describe, expect, test } from "bun:test";
import {
  ABORT_GRACE_MS,
  type ApprovalResult,
  executeApprovalBatch,
  overlayPartialResults,
} from "@/agent/approval-execution";
import {
  clearAllSubagents,
  getSubagents,
  interruptActiveSubagents,
  registerSubagent,
  registerSubagentAbortHook,
} from "@/agent/subagent-state";
import { INTERRUPTED_BY_USER } from "@/constants";

const result = (toolCallId: string): ApprovalResult => ({
  type: "tool",
  tool_call_id: toolCallId,
  status: "success",
  tool_return: `${toolCallId}-done`,
});

describe("settleApprovalExecutionTasks abort race", () => {
  test("executeApprovalBatch unwinds on abort with completed partial results", async () => {
    const controller = new AbortController();
    const decisions = [
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-a",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-b",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
    ];

    const promise = executeApprovalBatch(decisions, undefined, {
      abortSignal: controller.signal,
      toolContextId: "context-abort-race",
      executeTool: (async (
        _toolName: string,
        _args: Record<string, unknown>,
        opts: { toolCallId: string },
      ): Promise<{ toolReturn: string; status: "success" }> => {
        if (opts.toolCallId === "call-a") {
          return { toolReturn: "call-a-done", status: "success" };
        }
        await Bun.sleep(10_000);
        return { toolReturn: "call-b-done", status: "success" };
      }) as never,
    });

    await Bun.sleep(20);
    controller.abort();
    const error = (await promise.then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    )) as Error & { partialResults?: ApprovalResult[] };

    expect(error.name).toBe("AbortError");
    expect(error.partialResults).toEqual([result("call-a")]);
  });

  test("mid-batch abort resolves with real results when tools honor the signal in the grace window", async () => {
    const controller = new AbortController();
    const decisions = [
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-a",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-b",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
    ];

    const promise = executeApprovalBatch(decisions, undefined, {
      abortSignal: controller.signal,
      toolContextId: "context-abort-race",
      executeTool: (async (
        _toolName: string,
        _args: Record<string, unknown>,
        opts: { toolCallId: string; signal?: AbortSignal },
      ): Promise<{ toolReturn: string; status: "success" }> => {
        if (opts.toolCallId === "call-a") {
          return { toolReturn: "call-a-done", status: "success" };
        }
        await Bun.sleep(30);
        if (opts.signal?.aborted) {
          return { toolReturn: "call-b-interrupted", status: "success" };
        }
        return { toolReturn: "call-b-done", status: "success" };
      }) as never,
    });

    await Bun.sleep(10);
    controller.abort();
    const results = await promise;
    expect(results.map((r) => r.tool_call_id)).toEqual(["call-a", "call-b"]);
  });

  test("late onChunk from a discarded straggler is suppressed after the grace-expiry throw", async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const decisions = [
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-a",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
      {
        type: "approve" as const,
        approval: {
          toolCallId: "call-b",
          toolName: "Read",
          toolArgs: "{}",
        },
      },
    ];

    const promise = executeApprovalBatch(
      decisions,
      (chunk) => {
        chunks.push(chunk.tool_call_id);
      },
      {
        abortSignal: controller.signal,
        toolContextId: "context-abort-race",
        executeTool: (async (
          _toolName: string,
          _args: Record<string, unknown>,
          opts: { toolCallId: string },
        ): Promise<{ toolReturn: string; status: "success" }> => {
          if (opts.toolCallId === "call-a") {
            return { toolReturn: "call-a-done", status: "success" };
          }
          await Bun.sleep(ABORT_GRACE_MS + 150);
          return { toolReturn: "call-b-done", status: "success" };
        }) as never,
      },
    );

    await Bun.sleep(10);
    controller.abort();
    const error = (await promise.then(
      () => {
        throw new Error("expected rejection");
      },
      (e: unknown) => e,
    )) as Error & { partialResults?: ApprovalResult[] };
    expect(error.name).toBe("AbortError");
    expect(error.partialResults).toEqual([result("call-a")]);

    await Bun.sleep(250);
    expect(chunks).toEqual(["call-a"]);
  });
});

describe("subagent abort hooks", () => {
  afterEach(() => {
    clearAllSubagents();
  });

  test("scoped interrupt only stops subagents in that conversation", () => {
    const aborted: string[] = [];
    registerSubagent(
      "sub-scope-conv1",
      "general-purpose",
      "scoped",
      undefined,
      false,
      true,
      { agentId: "agent-1", conversationId: "conv-1" },
    );
    registerSubagent(
      "sub-scope-conv2",
      "general-purpose",
      "scoped",
      undefined,
      false,
      true,
      { agentId: "agent-1", conversationId: "conv-2" },
    );
    registerSubagentAbortHook("sub-scope-conv1", () => {
      aborted.push("sub-scope-conv1");
    });
    registerSubagentAbortHook("sub-scope-conv2", () => {
      aborted.push("sub-scope-conv2");
    });

    interruptActiveSubagents(INTERRUPTED_BY_USER, {
      agentId: "agent-1",
      conversationId: "conv-1",
    });

    expect(aborted).toEqual(["sub-scope-conv1"]);
    const other = getSubagents().find((a) => a.id === "sub-scope-conv2");
    expect(other?.status).toBe("pending");
  });

  test("scoped interrupt skips subagents of other agents", () => {
    const aborted: string[] = [];
    registerSubagent(
      "sub-scope-other-agent",
      "general-purpose",
      "other agent",
      undefined,
      false,
      true,
      { agentId: "agent-2", conversationId: "conv-1" },
    );
    registerSubagentAbortHook("sub-scope-other-agent", () => {
      aborted.push("sub-scope-other-agent");
    });

    interruptActiveSubagents(INTERRUPTED_BY_USER, {
      agentId: "agent-1",
      conversationId: "conv-1",
    });

    expect(aborted).toEqual([]);
  });

  test("default-conversation interrupt does not hit explicit-conversation subagents", () => {
    const aborted: string[] = [];
    registerSubagent(
      "sub-default-parent",
      "general-purpose",
      "default parent",
      undefined,
      false,
      true,
      { agentId: "agent-1", conversationId: "default" },
    );
    registerSubagent(
      "sub-explicit-parent",
      "general-purpose",
      "explicit parent",
      undefined,
      false,
      true,
      { agentId: "agent-1", conversationId: "conv-1" },
    );
    registerSubagentAbortHook("sub-default-parent", () => {
      aborted.push("sub-default-parent");
    });
    registerSubagentAbortHook("sub-explicit-parent", () => {
      aborted.push("sub-explicit-parent");
    });

    interruptActiveSubagents(INTERRUPTED_BY_USER, {
      agentId: "agent-1",
      conversationId: "default",
    });

    expect(aborted).toEqual(["sub-default-parent"]);
  });

  test("default-conversation interrupt still reaches legacy unscoped subagents", () => {
    const aborted: string[] = [];
    registerSubagent(
      "sub-default-legacy",
      "general-purpose",
      "legacy unscoped",
      undefined,
      false,
      true,
      { agentId: "agent-1", conversationId: null },
    );
    registerSubagentAbortHook("sub-default-legacy", () => {
      aborted.push("sub-default-legacy");
    });

    interruptActiveSubagents(INTERRUPTED_BY_USER, {
      agentId: "agent-1",
      conversationId: "default",
    });

    expect(aborted).toEqual(["sub-default-legacy"]);
  });
});

describe("overlayPartialResults", () => {
  const synthetic = (toolCallId: string): ApprovalResult => ({
    type: "tool",
    tool_call_id: toolCallId,
    tool_return: INTERRUPTED_BY_USER,
    status: "error",
  });

  test("real partials replace synthetic interrupted results for the same tool", () => {
    const queued = [synthetic("t1"), synthetic("t2")];
    const overlaid = overlayPartialResults(queued, [result("t1")]);
    expect(overlaid).toEqual([result("t1"), synthetic("t2")]);
  });
});
