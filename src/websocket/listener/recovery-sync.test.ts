import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STALE_APPROVAL_RECOVERY_DENIAL_REASON,
  STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
} from "@/agent/turn-recovery-policy";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import {
  createInterruptedTurnStore,
  recordListenerWork,
} from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { getPendingControlRequests } from "./runtime";
import { replaySyncStateForRuntime } from "./sync-replay";
import type { LocalTransport } from "./transport";
import type {
  ConversationRuntime,
  IncomingMessage,
  StartListenerOptions,
} from "./types";

class MockTransport implements LocalTransport {
  readonly kind = "local" as const;
  readonly bufferedAmount = 0;
  readonly sent: string[] = [];

  isOpen(): boolean {
    return true;
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

function createScopedRuntime(): ConversationRuntime {
  return getOrCreateScopedRuntime(createRuntime(), "agent-1", "conv-1");
}

const scope = { agent_id: "agent-1", conversation_id: "conv-1" } as const;

function createDeps(
  pendingApprovals: Array<{
    toolCallId: string;
    toolName: string;
    toolArgs: string;
  }>,
) {
  return {
    getBackend: (() => ({
      retrieveAgent: async () => ({ id: "agent-1" }),
    })) as never,
    getResumeDataFromBackend: (async () => ({
      pendingApproval: pendingApprovals[0] ?? null,
      pendingApprovals,
      messageHistory: [],
    })) as never,
  };
}

const askUserQuestionApproval = {
  toolCallId: "call-ask-1",
  toolName: "AskUserQuestion",
  toolArgs: JSON.stringify({
    questions: [
      {
        question: "Proceed?",
        header: "Plan",
        options: [
          { label: "Yes", description: "Go ahead" },
          { label: "No", description: "Stop" },
        ],
      },
    ],
  }),
};

const bashApproval = {
  toolCallId: "call-bash-1",
  toolName: "Bash",
  toolArgs: '{"command":"pwd"}',
};

function connectRuntime(runtime: ConversationRuntime): MockTransport {
  const transport = new MockTransport();
  const options: StartListenerOptions = {
    connectionId: "cloud-relay",
    wsUrl: "local://cloud-relay",
    deviceId: "test-device",
    connectionName: "cloud-relay",
    onConnected: () => {},
    onDisconnected: () => {},
    onError: () => {},
  };
  openListenerConnection({
    runtime: runtime.listener,
    connectionId: options.connectionId,
    writer: transport,
    options,
  });
  markListenerConnectionInitialized(runtime.listener, options.connectionId);
  return transport;
}

describe("recoverApprovalStateForSync restart recovery", () => {
  test("owner sync with only stale denials holds them for an immediate turn", async () => {
    const runtime = createScopedRuntime();
    const stale = [
      { toolCallId: "call-read-1", toolName: "Read", toolArgs: "{}" },
      bashApproval,
      { toolCallId: "call-write-1", toolName: "Write", toolArgs: "{}" },
    ];

    await recoverApprovalStateForSync(runtime, scope, createDeps(stale), {
      resumeInterruptedTurn: true,
    });

    expect(runtime.pendingInterruptedResults).toBeNull();
    expect(runtime.pendingInterruptedContext).toBeNull();
    const recovered = runtime.recoveredApprovalState;
    expect(recovered?.autoDecisions).toEqual(
      stale.map((approval) => ({
        type: "deny",
        approval,
        reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
      })),
    );
    expect(getPendingControlRequests(runtime.listener, scope)).toHaveLength(0);
  });

  test("observer sync with only stale denials parks them for this listener's next user message", async () => {
    const runtime = createScopedRuntime();

    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([bashApproval]),
    );

    expect(runtime.recoveredApprovalState).toBeNull();
    expect(runtime.pendingInterruptedResults).toEqual([
      {
        type: "approval",
        tool_call_id: "call-bash-1",
        approve: false,
        reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
      },
    ]);
    expect(runtime.pendingInterruptedContext).toEqual({
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      continuationEpoch: runtime.continuationEpoch,
    });
    expect(getPendingControlRequests(runtime.listener, scope)).toHaveLength(0);

    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([bashApproval]),
      { resumeInterruptedTurn: true },
    );
    expect(runtime.pendingInterruptedResults).toBeNull();
    expect(runtime.pendingInterruptedContext).toBeNull();
    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      {
        type: "deny",
        approval: bashApproval,
        reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
      },
    ]);
  });

  test("owner sync partitions a mixed predecessor and successor approval batch", async () => {
    const runtime = createScopedRuntime();
    const successorApproval = {
      toolCallId: "call-successor",
      toolName: "Bash",
      toolArgs: "{}",
    };
    const recorded = {
      agentId: "agent-1",
      conversationId: "conv-1",
      runId: "run-predecessor",
      toolCallIds: [bashApproval.toolCallId],
      results: [],
      requestOtid: "request-predecessor",
      workingDirectory: "/project",
      revision: "revision-predecessor",
      recoveryClaimCompletion: {
        lineageId: "lineage-predecessor",
        state: "running" as const,
        effectRevision: "revision-predecessor",
        independentSuccessor: true,
      },
    };

    expect(
      await recoverApprovalStateForSync(
        runtime,
        scope,
        {
          ...createDeps([bashApproval, successorApproval]),
          readInterruptedTurn: () => recorded,
        },
        { resumeInterruptedTurn: true },
      ),
    ).toBeUndefined();
    expect(runtime.recoveredApprovalState?.allApprovals).toEqual([
      bashApproval,
    ]);
    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      expect.objectContaining({ approval: bashApproval }),
    ]);
    expect(runtime.pendingInterruptedResults).toBeNull();
  });

  test.each([true, false])(
    "sync distinguishes started calls from unknown calls (owner=%s)",
    async (resumeInterruptedTurn) => {
      const runtime = createScopedRuntime();
      await recoverApprovalStateForSync(
        runtime,
        scope,
        {
          ...createDeps([bashApproval, askUserQuestionApproval]),
          readInterruptedTurn: () => ({
            agentId: "agent-1",
            conversationId: "conv-1",
            runId: "run-started",
            toolCallIds: [bashApproval.toolCallId],
            unstartedToolCallIds: [],
            results: [],
            requestOtid: "request-started",
            workingDirectory: "/project",
          }),
        },
        { resumeInterruptedTurn },
      );

      if (!resumeInterruptedTurn) {
        expect(runtime.pendingInterruptedResults).toMatchObject([
          {
            tool_call_id: bashApproval.toolCallId,
            reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
          },
          {
            tool_call_id: askUserQuestionApproval.toolCallId,
            reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
          },
        ]);
        return;
      }
      expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
        {
          type: "deny",
          approval: bashApproval,
          reason: STARTED_TOOL_CALL_RECOVERY_DENIAL_REASON,
        },
        {
          type: "deny",
          approval: askUserQuestionApproval,
          reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
        },
      ]);
    },
  );

  test("observer sync leaves explicitly unstarted work for the owner", async () => {
    const runtime = createScopedRuntime();
    const recorded = {
      agentId: "agent-1",
      conversationId: "conv-1",
      runId: "run-unstarted",
      toolCallIds: [bashApproval.toolCallId],
      unstartedToolCallIds: [bashApproval.toolCallId],
      results: [],
      requestOtid: "request-unstarted",
      workingDirectory: "/project",
      revision: "revision-unstarted",
      recoveryClaimCompletion: {
        lineageId: "lineage-unstarted",
        state: "running" as const,
        effectRevision: "revision-unstarted",
        independentSuccessor: true,
      },
    };
    const deps = {
      ...createDeps([bashApproval]),
      readInterruptedTurn: () => recorded,
    };

    expect(await recoverApprovalStateForSync(runtime, scope, deps)).toBe(
      "deferred",
    );
    expect(runtime.pendingInterruptedResults).toBeNull();
    expect(runtime.recoveredApprovalState).toBeNull();

    await recoverApprovalStateForSync(runtime, scope, deps, {
      resumeInterruptedTurn: true,
    });
    expect(runtime.recoveredApprovalState?.autoDecisions).toEqual([
      { type: "approve", approval: bashApproval },
    ]);
    expect(runtime.recoveredApprovalState).toMatchObject({
      interruptedRevision: "revision-unstarted",
      recoveryLineageId: "lineage-unstarted",
      recoveryUsesIndependentSuccessor: true,
    });
  });

  test("an observer sync never starts a turn for another process's pending tool call", async () => {
    const runtime = createScopedRuntime();
    const transport = connectRuntime(runtime);
    const processed: IncomingMessage[] = [];

    await replaySyncStateForRuntime(
      runtime.listener,
      transport as never,
      scope,
      {
        recoverApprovals: true,
        forceDeviceStatus: true,
        connectionId: "cloud-relay",
        recoverApprovalStateForSync: async (
          scopedRuntime,
          recoveredScope,
          _deps,
          recoverOpts,
        ) => {
          await recoverApprovalStateForSync(
            scopedRuntime,
            recoveredScope,
            createDeps([bashApproval]),
            recoverOpts,
          );
        },
        processIncomingMessage: async (message) => {
          processed.push(message);
        },
      },
    );
    await Bun.sleep(5);

    expect(processed).toHaveLength(0);
    expect(runtime.isProcessing).toBe(false);
    expect(runtime.recoveredApprovalState).toBeNull();
    expect(runtime.pendingInterruptedResults).toEqual([
      {
        type: "approval",
        tool_call_id: "call-bash-1",
        approve: false,
        reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
      },
    ]);
    const statusFrames = transport.sent
      .map((payload) => JSON.parse(payload))
      .filter((frame) => frame.type === "update_loop_status");
    expect(statusFrames.length).toBeGreaterThan(0);
    expect(statusFrames[0]?.loop_status.status).toBe("WAITING_ON_INPUT");
  });

  test("mixed batch stages stale denials for every interrupted call", async () => {
    const runtime = createScopedRuntime();

    await recoverApprovalStateForSync(
      runtime,
      scope,
      createDeps([bashApproval, askUserQuestionApproval]),
    );

    expect(runtime.pendingInterruptedResults).toEqual(
      [bashApproval, askUserQuestionApproval].map((approval) => ({
        type: "approval",
        tool_call_id: approval.toolCallId,
        approve: false,
        reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON,
      })),
    );
    expect(getPendingControlRequests(runtime.listener, scope)).toHaveLength(0);
  });

  test("routing contexts from an interrupted turn lease survive a restart into recovery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "listener-routing-restart-"));
    const routingContexts = [
      { client_message_id: "cm-1", routing_context: { thread: "t-1" } },
      { client_message_id: "cm-2", routing_context: { thread: "t-2" } },
    ];
    try {
      const crashed = createRuntime();
      crashed.connectionId = "conn-crashed";
      const before = getOrCreateScopedRuntime(crashed, "agent-1", "conv-1");
      before.turnLifecycle.begin({
        origin: "message",
        workingDirectory: "/project",
        routingContexts,
      });
      recordListenerWork(
        before,
        { runId: "run-1", toolCallIds: [bashApproval.toolCallId] },
        "before_tool_execution",
        undefined,
        undefined,
        createInterruptedTurnStore(directory),
      );

      const restarted = createInterruptedTurnStore(directory);
      const after = createScopedRuntime();
      await recoverApprovalStateForSync(
        after,
        scope,
        {
          ...createDeps([bashApproval]),
          readInterruptedTurn: () => restarted.read("agent-1", "conv-1"),
        },
        { resumeInterruptedTurn: true },
      );

      expect(restarted.read("agent-1", "conv-1")?.routingContexts).toEqual(
        routingContexts,
      );
      expect(after.recoveredApprovalState?.routingContexts).toEqual(
        routingContexts,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("sync wiring replays only explicitly unstarted approvals", () => {
    const recoveryPath = fileURLToPath(
      new URL("./recovery-sync.ts", import.meta.url),
    );
    const source = readFileSync(recoveryPath, "utf-8");

    expect(source).toContain('type: "deny" as const,');
    expect(source).toContain("STALE_APPROVAL_RECOVERY_DENIAL_REASON");
    expect(source).toContain("recorded.unstartedToolCallIds?.includes");
    expect(source).toContain('type: "approve" as const');
    expect(source).toContain("clearRecoveredApprovalState(runtime);");
    expect(source).not.toContain("isInteractiveApprovalTool");
    expect(source).not.toContain("classifyApprovalsWithSuggestions(");
    expect(source).not.toContain("buildRecoveredAutoDecisions(");
    expect(source).not.toContain("executeApprovalBatch");
  });
});
