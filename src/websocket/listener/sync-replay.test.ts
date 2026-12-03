import { describe, expect, mock, spyOn, test } from "bun:test";
import fs, {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalDecision } from "@/agent/approval-execution";
import { clearPendingMessages } from "@/utils/message-queue-bridge";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { startRecoveredApprovalContinuation } from "./recovery";
import { recoverApprovalStateForSync } from "./recovery-sync";
import { replaySyncStateForRuntime } from "./sync-replay";
import {
  claimPendingTeleportAtBoundary,
  clearExpectedInboundTeleport,
  expectInboundTeleport,
  finalizeClaimedTeleport,
  handleTeleportRequest,
  isInboundTeleportExpected,
  isRuntimeTeleportPending,
} from "./teleport";
import type { LocalTransport } from "./transport";
import {
  createTurnFinishedStore,
  defaultTurnFinishedDirectory,
  encodeTurnFinishedScope,
  TURN_FINISHED_REPLAY_TTL_MS,
} from "./turn-finished-replay";
import type {
  ConversationRuntime,
  IncomingMessage,
  StartListenerOptions,
} from "./types";
import { __listenerWarmupTestUtils } from "./warmup";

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

const scope = {
  agent_id: "agent-sync-teleport-fixture",
  conversation_id: "conv-sync-teleport-fixture",
} as const;

const sourceYieldedApproval = {
  toolCallId: "call-message-channel-1",
  toolName: "MessageChannel",
  toolArgs: '{"action":"send","channel":"slack","message":"hi"}',
};

function connectRuntime(): {
  runtime: ConversationRuntime;
  transport: MockTransport;
} {
  clearPendingMessages();
  const runtime = getOrCreateScopedRuntime(
    createRuntime(),
    "agent-sync-teleport-fixture",
    "conv-sync-teleport-fixture",
  );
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
  return { runtime, transport };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error("Timed out waiting for the recovered continuation");
}

async function sync(
  runtime: ConversationRuntime,
  transport: MockTransport,
  processed: IncomingMessage[],
): Promise<void> {
  await replaySyncStateForRuntime(runtime.listener, transport as never, scope, {
    scheduleWarmupsAfterSync: () => {},
    recoverApprovals: true,
    resumeInterruptedTurn: true,
    forceDeviceStatus: true,
    connectionId: "cloud-relay",
    recoverApprovalStateForSync: async (
      scopedRuntime,
      recoveredScope,
      _deps,
      recoverOpts,
    ) => {
      return recoverApprovalStateForSync(
        scopedRuntime,
        recoveredScope,
        {
          getBackend: (() => ({
            retrieveAgent: async () => ({ id: "agent-sync-teleport-fixture" }),
          })) as never,
          getResumeDataFromBackend: (async () => ({
            pendingApproval: sourceYieldedApproval,
            pendingApprovals: [sourceYieldedApproval],
            messageHistory: [],
          })) as never,
        },
        recoverOpts,
      );
    },
    recoveredContinuationDependencies: {
      ensureSecretsHydrated: async () => {},
      ensureModAdapters: async () => [],
      prepareToolExecutionContext: async () =>
        ({
          toolset: "codex",
          toolsetPreference: "auto",
          preparedToolContext: {
            contextId: "context-1",
            loadedToolNames: [],
            clientTools: [],
            clientSkills: [],
          },
        }) as never,
      executeApprovalBatch: (async (decisions: ApprovalDecision[]) =>
        decisions.map((decision) => ({
          type: "approval" as const,
          tool_call_id: decision.approval.toolCallId,
          approve: false,
          reason: decision.type === "deny" ? decision.reason : undefined,
        }))) as never,
    },
    processIncomingMessage: async (
      message,
      _socket,
      ownerRuntime,
      _onStatusChange,
      _connectionId,
      _batchId,
      turnLease,
    ) => {
      processed.push(message);
      if (turnLease) ownerRuntime.turnLifecycle.finish(turnLease, "end_turn");
    },
  });
}

describe("sync replay on a teleport source", () => {
  test("independent sync callers do not deny the successfully yielded tool", async () => {
    const { runtime, transport } = connectRuntime();
    const processed: IncomingMessage[] = [];
    const lease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: process.cwd(),
    });
    handleTeleportRequest({
      listener: runtime.listener,
      connectionId: "cloud-relay",
      command: {
        type: "teleport_request",
        request_id: "source-teleport",
        teleport_id: "source-teleport",
        runtime: scope,
        target: {
          connection_id: "target",
          device_id: "target-device",
          connection_name: "Target",
        },
      },
    });
    const pending = claimPendingTeleportAtBoundary({
      listener: runtime.listener,
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      activeTurn: true,
      continuation: {
        approvals: [
          {
            type: "approval",
            tool_call_id: sourceYieldedApproval.toolCallId,
            approve: true,
          },
        ],
      },
    });
    if (!pending) throw new Error("Expected pending source handoff");
    finalizeClaimedTeleport(runtime.listener, pending, () =>
      runtime.turnLifecycle.finish(lease, "cancelled"),
    );
    await sync(runtime, transport, processed);
    await sync(runtime, transport, processed);
    await Bun.sleep(20);
    expect(processed).toHaveLength(0);
    expect(runtime.recoveredApprovalState).toBeNull();
    runtime.recoveredApprovalState = {
      agentId: scope.agent_id,
      conversationId: scope.conversation_id,
      autoDecisions: [
        { type: "deny", approval: sourceYieldedApproval, reason: "stale" },
      ],
      allApprovals: [sourceYieldedApproval],
    };
    expect(
      await startRecoveredApprovalContinuation(runtime, transport, async () => {
        throw new Error("Source must not resume");
      }),
    ).toBe(false);
    runtime.recoveredApprovalState = null;
    expect(runtime.turnLifecycle.kind).toBe("idle");
    expect(
      isRuntimeTeleportPending(
        runtime.listener,
        scope.agent_id,
        scope.conversation_id,
      ),
    ).toBe(true);
    await sync(runtime, transport, processed);
    await sync(runtime, transport, processed);
    await Bun.sleep(20);
    expect(processed).toHaveLength(0);
    expect(runtime.recoveredApprovalState).toBeNull();
  });
});

describe("sync replay on a teleport destination", () => {
  test("does not finish the source's pending approvals while teleport_continue is expected", async () => {
    const { runtime, transport } = connectRuntime();
    const processed: IncomingMessage[] = [];
    expectInboundTeleport(runtime, "teleport-1");

    await sync(runtime, transport, processed);
    await sync(runtime, transport, processed);
    await Bun.sleep(5);

    expect(runtime.listener.conversationRuntimes.get(runtime.key)).toBe(
      runtime,
    );
    expect(processed).toHaveLength(0);
    expect(runtime.isProcessing).toBe(false);
    expect(runtime.recoveredApprovalState).toBeNull();
    const statusFrames = transport.sent
      .map((payload) => JSON.parse(payload))
      .filter((frame) => frame.type === "update_loop_status");
    expect(statusFrames.length).toBeGreaterThan(0);
    for (const frame of statusFrames) {
      expect(frame.loop_status.status).toBe("WAITING_ON_INPUT");
    }

    clearExpectedInboundTeleport(runtime);
    await sync(runtime, transport, processed);
    await waitFor(() => processed.length === 1);
    expect(processed[0]?.messages[0]).toMatchObject({
      type: "approval",
      approvals: [
        expect.objectContaining({
          tool_call_id: "call-message-channel-1",
          approve: false,
        }),
      ],
    });
  });

  test("an expectation whose teleport_continue never arrived expires", async () => {
    const { runtime, transport } = connectRuntime();
    const processed: IncomingMessage[] = [];
    expectInboundTeleport(runtime, "teleport-lost");
    runtime.expectedTeleportExpiresAt = Date.now() - 1;

    expect(isInboundTeleportExpected(runtime)).toBe(false);
    expect(runtime.expectedTeleportId).toBeNull();

    await sync(runtime, transport, processed);
    await waitFor(() => processed.length === 1);
  });
});

test("concurrent addressed sync reads only its null-agent scope with no durable writes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "listener-scoped-sync-"));
  const oldConfig = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = directory;
  const target = { agent_id: null, conversation_id: "default" };
  const id = "cloud-relay";
  try {
    const { runtime, transport } = connectRuntime();
    const listener = runtime.listener;
    for (let index = 0; index < 64; index++)
      getOrCreateScopedRuntime(listener, "dormant", String(index));
    subscribeListenerConnection(listener, id, target);
    const scoped = getOrCreateScopedRuntime(listener, null, "default");
    const forbidden = mock((): never => {
      throw new Error("listener-wide visit during scoped sync");
    });
    listener.conversationRuntimes.values = forbidden;
    listener.conversationRuntimes[Symbol.iterator] = forbidden;
    listener.promotePreparedInputTerminals = forbidden;
    const get = listener.conversationRuntimes.get.bind(
      listener.conversationRuntimes,
    );
    listener.conversationRuntimes.get = (key) => {
      if (key !== scoped.key) return forbidden();
      return get(key);
    };
    listener.workingDirectoryByConversation.set(
      scoped.key,
      join(directory, "absent"),
    );
    const terminals = defaultTurnFinishedDirectory();
    const other = ["dormant", "0"] as const;
    const terminal = createTurnFinishedStore(terminals).put(...other, {
      type: "turn_finished",
      turn_id: "offline",
      stop_reason: "end_turn",
    });
    const foreignPath = join(
      terminals,
      `${encodeTurnFinishedScope(...other)}.json`,
    );
    const dormantRecord = JSON.stringify({
      agentId: other[0],
      conversationId: other[1],
      terminals: [
        { ...terminal, createdAt: Date.now() - TURN_FINISHED_REPLAY_TTL_MS },
      ],
    });
    writeFileSync(foreignPath, dormantRecord);
    const terminalMtime = statSync(terminals, { bigint: true }).mtimeNs;
    const before = readdirSync(directory);
    const mtime = statSync(directory, { bigint: true }).mtimeNs;
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const recover = mock(async (owner: ConversationRuntime) => {
      expect(owner).toBe(scoped);
      await pending;
      return recoverApprovalStateForSync(owner, target);
    });
    const read = () =>
      replaySyncStateForRuntime(listener, transport as never, target, {
        connectionId: id,
        recoverApprovalStateForSync: recover,
        forceDeviceStatus: true,
        scheduleWarmupsAfterSync: () => {},
      });
    const listings = spyOn(fs, "readdirSync");
    try {
      const requests = Promise.all([read(), read()]);
      expect(recover).toHaveBeenCalledTimes(1);
      release();
      await requests;
      expect(listings.mock.calls.some(([path]) => path === terminals)).toBe(
        false,
      );
    } finally {
      listings.mockRestore();
    }
    const replies = transport.sent.map((s) => JSON.parse(s));
    expect(
      replies.filter((m) => m.type === "update_device_status"),
    ).toHaveLength(2);
    expect(
      replies.every(
        (m) =>
          m.runtime.agent_id === null &&
          m.runtime.conversation_id === "default",
      ),
    ).toBe(true);
    expect(forbidden).not.toHaveBeenCalled();
    expect(readFileSync(foreignPath, "utf8")).toBe(dormantRecord);
    expect(statSync(terminals, { bigint: true }).mtimeNs).toBe(terminalMtime);
    expect(readdirSync(directory)).toEqual(before);
    expect(statSync(directory, { bigint: true }).mtimeNs).toBe(mtime);
  } finally {
    if (oldConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = oldConfig;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clean syncs prefetch agent metadata once and leave checkout and secret hydration to the turn", async () => {
  const { runtime, transport } = connectRuntime();
  const id = "cloud-relay";
  subscribeListenerConnection(runtime.listener, id, scope);
  const checkout = mock(async () => true);
  const hydrate = mock(async () => {});
  const metadata = { name: "agent", description: null, lastRunAt: null };
  const pending = Promise.withResolvers<typeof metadata>();
  const fetchMetadata = mock((_agentId: string) => pending.promise);
  __listenerWarmupTestUtils.setWarmupDepsForTests({
    ensureMemfsSyncedForAgent: checkout,
    ensureSecretsHydratedForAgent: hydrate,
    fetchListenerAgentMetadata: fetchMetadata,
  });
  try {
    const sync = () =>
      replaySyncStateForRuntime(runtime.listener, transport as never, scope, {
        connectionId: id,
        recoverApprovals: false,
      });
    await Promise.all([sync(), sync()]);
    expect(transport.sent.map((frame) => JSON.parse(frame).type)).toContain(
      "update_loop_status",
    );
    expect(checkout).not.toHaveBeenCalled();
    expect(hydrate).not.toHaveBeenCalled();
    expect(fetchMetadata.mock.calls).toEqual([[scope.agent_id]]);
    pending.resolve(metadata);
    expect(
      await runtime.listener.agentMetadataByAgent.get(scope.agent_id),
    ).toEqual(metadata);
  } finally {
    pending.resolve(metadata);
    __listenerWarmupTestUtils.resetWarmupDepsForTests();
  }
});
