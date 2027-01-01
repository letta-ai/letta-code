import { expect, mock, test } from "bun:test";
import { clearPendingMessages } from "@/utils/message-queue-bridge";
import {
  closeListenerConnection,
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "./connection";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { supportsTurnRecoveryOwner } from "./identity";
import { createRuntime } from "./lifecycle";
import { replaySyncStateForRuntime } from "./sync-replay";
import { expectInboundTeleport, handleTeleportRequest } from "./teleport";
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
    connectionId: "conn-1",
    wsUrl: "local://conn-1",
    deviceId: "test-device",
    connectionName: "conn-1",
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
  runtime.listener.connectionId = options.connectionId;
  runtime.listener.connectionGeneration = "generation";
  subscribeListenerConnection(runtime.listener, options.connectionId, scope);
  return { runtime, transport };
}

function setup() {
  const { runtime, transport } = connectRuntime();
  const listener = runtime.listener;
  const processed: IncomingMessage[] = [];
  const read = mock(async () => ({
    pendingApprovals: [sourceYieldedApproval],
    pendingApproval: sourceYieldedApproval,
    messageHistory: [],
  }));
  const options: NonNullable<Parameters<typeof replaySyncStateForRuntime>[3]> =
    {
      connectionId: "conn-1",
      resumeInterruptedTurn: true,
      externalTools: {
        hash: "tools",
        tools: [
          {
            name: "lookup",
            description: "Search",
            parameters: { type: "object", properties: {} },
            auto_background: false,
          },
        ],
      },
      getBackend: () =>
        ({
          retrieveAgent: async () => ({ id: scope.agent_id }),
          latestConversationRun: async () => ({
            status: "completed",
            agent_id: scope.agent_id,
            conversation_id: scope.conversation_id,
          }),
        }) as never,
      getResumeDataFromBackend: read,
      getRecoveryEligibility: async () => "owned",
      scheduleWarmupsAfterSync: () => {},
      processIncomingMessage: async (
        msg,
        _socket,
        _runtime,
        _status,
        _connection,
        _batch,
        lease,
      ) => {
        expect(lease?.inlineExternalTools?.tools.has("lookup")).toBe(true);
        expect(lease && runtime.turnLifecycle.isCurrent(lease)).toBe(true);
        processed.push(msg);
      },
    };
  return {
    runtime,
    listener,
    read,
    loopStatuses: () =>
      transport.sent
        .map((payload) => JSON.parse(payload))
        .filter((frame) => frame.type === "update_loop_status")
        .map((frame) => frame.loop_status.status),
    processed,
    options,
    sync: () => replaySyncStateForRuntime(listener, transport, scope, options),
  };
}
test("ordinary sync does not discover or execute pending work", async () => {
  const { options, read, sync } = setup();
  options.resumeInterruptedTurn = false;
  options.externalTools = undefined;
  await sync();
  expect(read).not.toHaveBeenCalled();
});
test("explicit resume closes an unverified call without executing it", async () => {
  const { processed, sync, read, options } = setup();
  options.terminalConsumerId = "consumer-1";
  await sync();
  expect(read).toHaveBeenCalledTimes(1);
  expect(processed).toMatchObject([
    {
      suppressActingUserFallback: true,
      terminalConsumerIds: ["consumer-1"],
      messages: [
        {
          type: "approval",
          approvals: [
            { tool_call_id: sourceYieldedApproval.toolCallId, approve: false },
          ],
        },
      ],
    },
  ]);
});
test.each(["created", "pending", "running"])(
  "declines a %s run",
  async (status) => {
    const { options, sync, processed, runtime } = setup();
    options.getBackend = () =>
      ({
        retrieveAgent: async () => ({}),
        latestConversationRun: async () => ({ status }),
      }) as never;
    await expect(sync()).rejects.toThrow(/not applied/);
    expect(processed).toHaveLength(0);
    expect(runtime.turnLifecycle.kind).toBe("idle");
  },
);
test.each(["generation", "conflict", "handoff", "replacement"])(
  "fences a %s during a backend read",
  async (kind) => {
    const { options, sync, listener, processed, runtime } = setup();
    options.getRecoveryEligibility = async () => {
      if (kind === "generation") listener.connectionGeneration = "new";
      if (kind === "handoff") expectInboundTeleport(runtime, "inbound");
      if (kind === "replacement")
        runtime.turnLifecycle.begin({
          origin: "message",
          workingDirectory: process.cwd(),
        });
      return kind === "conflict" ? "conflict" : "owned";
    };
    await expect(sync()).rejects.toThrow(/not applied/);
    expect(processed).toHaveLength(0);
    expect(runtime.turnLifecycle.kind).toBe(
      kind === "replacement" ? "active" : "idle",
    );
    expect(runtime.inlineToolCache).toBeUndefined();
  },
);
test("a pending outbound teleport blocks resume", async () => {
  const { runtime, sync, read } = setup();
  handleTeleportRequest({
    listener: runtime.listener,
    connectionId: "conn-1",
    command: {
      type: "teleport_request",
      runtime: scope,
      teleport_id: "outbound",
    } as never,
  });
  await expect(sync()).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

test("paired recovery ownership is independent of local state", () => {
  const { listener } = setup();
  expect(supportsTurnRecoveryOwner(listener)).toBe(true);
  listener.connectionGeneration = null;
  expect(supportsTurnRecoveryOwner(listener)).toBe(false);
});
test("explicit sync with no pending work never starts a turn or claims inline tools", async () => {
  const { sync, options, processed, runtime, loopStatuses } = setup();
  options.getResumeDataFromBackend = async () => ({
    pendingApproval: null,
    pendingApprovals: [],
    messageHistory: [],
  });
  await sync();
  expect(loopStatuses()).toEqual(["WAITING_ON_INPUT"]);
  expect(runtime.inlineToolCache).toBeUndefined();
  options.externalTools = undefined;
  await sync();
  expect(processed).toHaveLength(0);
  expect(runtime.turnLifecycle.kind).toBe("idle");
});
test("a generation change during replay releases the lease without resuming", async () => {
  const { sync, options, processed, runtime, listener, loopStatuses } = setup();
  options.scheduleWarmupsAfterSync = () => {
    listener.connectionGeneration = "replacement";
  };
  await expect(sync()).rejects.toThrow(/not applied/);
  expect(loopStatuses()).toEqual(["SENDING_API_REQUEST"]);
  expect(processed).toHaveLength(0);
  expect(runtime.turnLifecycle.kind).toBe("idle");
});
test("disconnect cancels only the acquired resume lease", async () => {
  const { sync, options, runtime, listener, loopStatuses } = setup();
  const release = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  options.processIncomingMessage = async (...args) => {
    signal = args[6]?.signal;
    await release.promise;
  };
  await sync();
  expect(loopStatuses()).toEqual(["SENDING_API_REQUEST"]);
  expect(signal?.aborted).toBe(false);
  closeListenerConnection(listener, "conn-1");
  expect(signal?.aborted).toBe(true);
  release.resolve();
  await Bun.sleep(0);
  expect(runtime.turnLifecycle.kind).toBe("idle");
});
test("two overlapping resumes cannot both start a continuation", async () => {
  const { sync, processed, options } = setup();
  const release = Promise.withResolvers<void>();
  const read = options.getResumeDataFromBackend;
  if (!read) throw new Error("Missing resume reader");
  options.getResumeDataFromBackend = async (...args) => {
    await release.promise;
    return read(...args);
  };
  const first = sync();
  await expect(sync()).rejects.toThrow();
  release.resolve();
  await first;
  expect(processed).toHaveLength(1);
});
