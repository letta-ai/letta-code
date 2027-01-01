import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import * as approvals from "@/agent/check-approval";
import * as messageApi from "@/agent/message";
import { __testSetBackend, APIBackend, getBackend } from "@/backend";
import * as agents from "@/backend/api/agents";
import { getAppServerInfoResponse } from "@/websocket/listener/commands/app-server-info";
import {
  markListenerConnectionInitialized,
  openListenerConnection,
  subscribeListenerConnection,
} from "@/websocket/listener/connection";
import {
  getOrCreateScopedRuntime,
  restoreDurableQueuedInputs,
} from "@/websocket/listener/conversation-runtime";
import {
  __listenerIdentityTestUtils,
  getSpawnerListenerInstanceId,
} from "@/websocket/listener/identity";
import { enqueueInboundUserMessage } from "@/websocket/listener/inbound-queue";
import {
  commitAdmittedInput,
  createAcceptedInputDispositionLedger,
  reserveInputDisposition,
} from "@/websocket/listener/input-disposition";
import { dispositionKey } from "@/websocket/listener/input-disposition-schema";
import { createInterruptedTurnStore } from "@/websocket/listener/interrupted-turn-record";
import { createRuntime } from "@/websocket/listener/lifecycle";
import { prepareCommittedQueuedTurn } from "@/websocket/listener/queue";
import { recoverRecordedTurns } from "@/websocket/listener/recover-recorded-turn";
import { createRestoredQueuePumpWake } from "@/websocket/listener/restored-queue-pump";
import {
  getActiveRuntime,
  setActiveRuntime,
} from "@/websocket/listener/runtime";
import { sendApprovalContinuationWithRetry } from "@/websocket/listener/send";
import { restoreConnectionStartup } from "@/websocket/listener/startup-recovery";
import { journalCronLog } from "@/websocket/listener/state/journal-cron";
import { drainJournalExecutors } from "@/websocket/listener/state/journal-executors";
import { JournalInputLedger } from "@/websocket/listener/state/journal-input-ledger";
import {
  bindTurnJournal,
  journalTurns,
} from "@/websocket/listener/state/journal-turn-store";
import { ListenerStateStore } from "@/websocket/listener/state/listener-state-store";
import { authorizeTurnSend } from "@/websocket/listener/state/pending-turn-send";
import {
  defaultInterruptedTurnDirectory,
  defaultTurnFinishedDirectory,
} from "@/websocket/listener/state/turn-directories";
import { replaySyncStateForRuntime } from "@/websocket/listener/sync-replay";
import { handleTeleportFailure } from "@/websocket/listener/teleport";
import { handleApprovalStop } from "@/websocket/listener/turn-approval";
import { createTurnCheckpoint } from "@/websocket/listener/turn-checkpoint";
import { createTurnFinishedStore } from "@/websocket/listener/turn-finished-replay";
import { finishListenerTurn } from "@/websocket/listener/turn-terminal";
import type { IncomingMessage } from "@/websocket/listener/types";

const connectionOptions = {
  connectionId: "conn-test",
  connectionName: "test",
  wsUrl: "ws://localhost",
  deviceId: "test",
  onError() {},
  onConnected() {},
  onDisconnected() {},
};
const scope = { agentId: "agent", conversationId: "conv" };
const original = {
  ...scope,
  requestOtid: "first-request",
  firstSendOtids: ["first-request"],
  runId: "first-run",
  results: [],
  toolCallIds: [],
  workingDirectory: "/",
};
let root: string;
let f: Awaited<ReturnType<typeof open>>;
let active: ReturnType<typeof getActiveRuntime>;
async function open() {
  const listener = createRuntime();
  listener.connectionId = "conn-test";
  const ledger = createAcceptedInputDispositionLedger({
    persistentPath: join(root, "inputs"),
  });
  listener.acceptedInputDispositionLedger = ledger;
  const state = await ListenerStateStore.open({
    configRoot: root,
    serverUrl: "test",
  });
  await JournalInputLedger.attach(state, ledger);
  const unbind = bindTurnJournal(
    state,
    defaultInterruptedTurnDirectory(),
    defaultTurnFinishedDirectory(),
  );
  setActiveRuntime(listener);
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agentId,
    scope.conversationId,
  );
  return {
    listener,
    ledger,
    state,
    runtime,
    turns: createInterruptedTurnStore(),
    terminals: createTurnFinishedStore(),
    async close() {
      unbind();
      await state.close();
    },
  };
}
async function reopen() {
  await f.close();
  f = await open();
}
beforeEach(async () => {
  active = getActiveRuntime();
  root = await mkdtemp(join(tmpdir(), "turn-handoff-"));
  f = await open();
});
afterEach(async () => {
  try {
    await f.close();
  } finally {
    setActiveRuntime(active);
    await rm(root, { force: true, recursive: true });
  }
});
async function admit(
  id: string,
  disposition: "queued" | "started" = "queued",
  origin?: string,
  recoveryOwner?: IncomingMessage["recoveryOwner"],
) {
  const identity = { domain: "input" as const, id };
  const incoming: IncomingMessage = {
    ...scope,
    type: "message",
    messages: [{ role: "user", content: id, otid: id, client_message_id: id }],
    durableInputIdentities: [identity],
    recoveryOwner,
    mcpOriginatorSuperRunId: origin,
    mcpOriginatorTokenPresent: !!origin,
  };
  const reservation = reserveInputDisposition(f.runtime, identity);
  if (reservation.kind !== "reserved")
    throw new Error("Expected input reservation");
  expect(
    await commitAdmittedInput(f.runtime, reservation.reservation, disposition, {
      incoming,
    }),
  ).toBe(true);
  if (disposition === "queued")
    expect(enqueueInboundUserMessage(f.runtime, incoming)).toBeTruthy();
  return identity;
}
type Recovery = NonNullable<Parameters<typeof recoverRecordedTurns>[1]>;
async function recover(lookup?: string[]) {
  await recoverRecordedTurns(
    f.listener,
    {
      store: f.turns,
      terminalStore: f.terminals,
      canRecover: async () => true,
      backend: {
        retrieveAgent: async () => ({}),
        retrieveRun: async () => ({
          status: "completed",
          stop_reason: "end_turn",
        }),
        streamConversationMessages: async (
          _: string,
          options: { otid: string },
        ) => {
          lookup?.push(options.otid);
          return {
            controller: new AbortController(),
            async *[Symbol.asyncIterator]() {
              yield { run_id: "second-run" };
            },
          };
        },
      } as unknown as Recovery["backend"],
      resume: (async () => ({
        pendingApprovals: [],
      })) as unknown as Recovery["resume"],
      acquireClaim: (async () => ({
        owned: true,
        release: async () => {},
        complete: async () => true,
      })) as unknown as Recovery["acquireClaim"],
    },
    scope,
  );
}
for (const sent of [false, true])
  test(`steering completion follows the second request (dispatched = ${sent})`, async () => {
    const old = await admit("old", "started");
    f.turns.write({ ...original, durableInputIdentities: [old] });
    f.runtime.turnLifecycle.begin({ origin: "message", workingDirectory: "/" });
    const next = await admit("next");
    const take = await prepareCommittedQueuedTurn(f.runtime, {
      continuation: true,
    });
    expect(take()).toBeTruthy();
    if (sent) await authorizeTurnSend(f.runtime, "second-request");
    await reopen();
    const looked: string[] = [];
    await recover(looked);
    expect(looked).toEqual(sent ? ["second-request"] : []);
    expect(
      f.ledger.entries.get(dispositionKey(f.runtime.key, old))?.replayCompleted,
    ).toBe(true);
    const entry = f.ledger.entries.get(dispositionKey(f.runtime.key, next));
    expect(entry?.replayCompleted === true).toBe(sent);
    if (!sent) {
      expect(entry?.queuedInput?.incoming.messages[0]).toMatchObject({
        content: "next",
      });
      expect(restoreDurableQueuedInputs(f.listener, f.terminals)).toBe(1);
    }
  });
test("a nested approval repair cannot take ownership of a pending user send", async () => {
  await admit("user");
  expect((await prepareCommittedQueuedTurn(f.runtime))()).toBeTruthy();
  const lease = f.runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: "/",
  });
  await authorizeTurnSend(f.runtime, "user");
  const submit = spyOn(messageApi, "sendMessageStream").mockRejectedValue(
    new Error("fixture stopped at submission"),
  );
  try {
    await expect(
      sendApprovalContinuationWithRetry(
        "conv",
        [{ type: "approval", approvals: [], otid: "repair" }],
        {},
        { kind: "local", bufferedAmount: 0, isOpen: () => true, send() {} },
        f.runtime,
        lease,
        { allowApprovalRecovery: false },
      ),
    ).rejects.toThrow("fixture stopped at submission");
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    submit.mockRestore();
  }
  await reopen();
  expect(f.turns.read("agent", "conv")?.pendingSend?.otid).toBe("user");
  const looked: string[] = [];
  await recover(looked);
  expect(looked).toEqual(["user"]);
});
test("a repaired approval terminal submits the parked steering message before completing it", async () => {
  const old = await admit("old", "started");
  f.turns.write({ ...original, durableInputIdentities: [old] });
  const lease = f.runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: "/",
  });
  const approval = { toolCallId: "call", toolName: "Read", toolArgs: "{}" };
  const exact = {
    type: "tool" as const,
    tool_call_id: "call",
    status: "success" as const,
    tool_return: "read",
  };
  const submit = spyOn(messageApi, "sendMessageStream").mockResolvedValue({
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {},
  } as unknown as Awaited<ReturnType<typeof messageApi.sendMessageStream>>);
  try {
    const result = await handleApprovalStop({
      approvals: [approval],
      runtime: f.runtime,
      socket: {
        kind: "local",
        bufferedAmount: 0,
        isOpen: () => true,
        send() {},
      },
      ...scope,
      turnWorkingDirectory: "/",
      turnPermissionModeState: { mode: "strict" },
      dequeuedBatchId: "original",
      msgRunIds: [],
      turnInput: { messages: [] },
      pendingNormalizationInterruptedToolCallIds: [],
      turnToolContextId: null,
      turnLease: lease,
      processOwnedTurn: true,
      buildSendOptions: () => ({}),
      dependencies: {
        classifyApprovals: async () => ({
          autoAllowed: [
            {
              approval,
              permission: { decision: "allow" },
              parsedArgs: {},
              context: null,
            },
          ],
          autoDenied: [],
          needsUserInput: [],
        }),
        executeApprovalBatch: async () => {
          await admit("steer");
          return [exact];
        },
        ensureSecretsHydrated: async () => {},
        sendApprovalContinuation: async (_, messages) => {
          expect(messages.some((m) => m.otid === "steer")).toBe(true);
          return {
            kind: "terminal",
            drainResult: { stopReason: "end_turn", apiDurationMs: 0 },
          };
        },
      },
    });
    expect(result.kind).toBe("continue");
    expect(submit.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({ content: "steer", otid: "steer" }),
    ]);
  } finally {
    submit.mockRestore();
  }
  await reopen();
  const looked: string[] = [];
  await recover(looked);
  expect(new Set(looked)).toEqual(new Set(["steer"]));
  expect(
    f.ledger.entries.get(
      dispositionKey(f.runtime.key, { domain: "input", id: "steer" }),
    )?.replayCompleted,
  ).toBe(true);
});
test("a scheduled retry rechecks the owner of a replacement turn", async () => {
  const prior = f.turns.write(original);
  let probes = 0;
  let retry: (() => Promise<void>) | undefined;
  await recoverRecordedTurns(
    f.listener,
    {
      canRecover: async () => {
        probes++;
        return false;
      },
      scheduleRetry: (run) => {
        retry = run;
        return () => {};
      },
    },
    scope,
  );
  expect(probes).toBe(1);
  if (!retry) throw new Error("Missing retry");
  f.turns.write({ ...original, recoveryOwner: "sync" }, prior.revision);
  await retry();
  expect(probes).toBe(1);
  expect(f.turns.read("agent", "conv")?.recoveryOwner).toBe("sync");
});

async function startSyncTurn() {
  const identity = await admit("first", "queued", undefined, "sync");
  expect((await prepareCommittedQueuedTurn(f.runtime))()).toBeTruthy();
  const lease = f.runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: "/",
  });
  await authorizeTurnSend(f.runtime, "first");
  const record = f.turns.read("agent", "conv");
  expect(record?.recoveryOwner).toBe("sync");
  return {
    lease,
    options: {
      ...scope,
      socket: {
        kind: "local" as const,
        bufferedAmount: 0,
        isOpen: () => true,
        send() {},
      },
      turnId: "first",
      durableInputIdentities: [identity],
      expectedInterruptedRevision: record?.revision,
    },
  };
}

test.each(["error", "llm_api_error", "max_steps"] as const)(
  "a sync-owned turn ending in %s releases the next queued input",
  async (stopReason) => {
    const { lease, options } = await startSyncTurn();
    await admit("next");
    expect(
      finishListenerTurn(f.runtime, lease, { ...options, stopReason }).finished,
    ).toBe(true);
    expect(f.turns.read("agent", "conv")).toBeNull();
    expect((await prepareCommittedQueuedTurn(f.runtime))()).toBeTruthy();
    expect(f.turns.read("agent", "conv")?.pendingSend?.otid).toBe("next");
  },
);

test("a terminal error cannot erase an outstanding recovery claim", async () => {
  const claim = { lineageId: "prior", state: "pending" as const };
  f.turns.write({ ...original, recoveryClaimCompletion: claim });
  const { lease, options } = await startSyncTurn();
  expect(
    finishListenerTurn(f.runtime, lease, { ...options, stopReason: "error" })
      .finished,
  ).toBe(true);
  await reopen();
  expect(f.turns.read("agent", "conv")?.recoveryClaimCompletion).toMatchObject({
    ...claim,
    independentSuccessor: true,
  });
});

test("restart retires a finished sync-owned error without resuming the turn", async () => {
  const { lease, options } = await startSyncTurn();
  expect(
    finishListenerTurn(f.runtime, lease, {
      ...options,
      stopReason: "error",
      forgetWork: () => {},
    }).finished,
  ).toBe(true);
  await admit("next");
  await reopen();
  expect(f.turns.read("agent", "conv")?.revision).toBe(
    options.expectedInterruptedRevision,
  );
  expect(restoreDurableQueuedInputs(f.listener, f.terminals)).toBe(1);
  expect((await prepareCommittedQueuedTurn(f.runtime))()).toBeNull();
  const connection = openListenerConnection({
    runtime: f.listener,
    connectionId: connectionOptions.connectionId,
    writer: { ...options.socket, kind: "runtime" },
    options: connectionOptions,
  });
  markListenerConnectionInitialized(f.listener, connection.id);
  const dispatched: IncomingMessage[] = [];
  f.listener.scheduleRestoredQueuePumps = createRestoredQueuePumpWake(
    f.listener,
    connectionOptions,
    async (input) => {
      dispatched.push(input);
    },
  );
  await recoverRecordedTurns(f.listener, {
    canRecover: async () => {
      throw new Error("Unexpected recovery");
    },
  });
  expect(f.turns.read("agent", "conv")).toBeNull();
  await f.runtime.messageQueue;
  expect(dispatched).toEqual([]);
  subscribeListenerConnection(f.listener, connection.id, {
    agent_id: scope.agentId,
    conversation_id: scope.conversationId,
  });
  await f.runtime.messageQueue;
  expect(dispatched).toMatchObject([
    { connectionId: connection.id, messages: [{ otid: "next" }] },
  ]);
  expect(f.turns.read("agent", "conv")?.pendingSend?.otid).toBe("next");
});

test("fresh dequeue waits for ordinary interrupted tool evidence to retire", async () => {
  const exact = {
    type: "tool" as const,
    status: "success" as const,
    tool_call_id: "effect",
    tool_return: "exact result",
  };
  f.turns.write({ ...original, toolCallIds: ["effect"], results: [exact] });
  await admit("later");
  expect((await prepareCommittedQueuedTurn(f.runtime))()).toBeNull();
  await reopen();
  expect(f.turns.read("agent", "conv")).toMatchObject({
    runId: "first-run",
    toolCallIds: ["effect"],
    results: [exact],
  });
  expect(f.state.rowCount("tool_results")).toBe(1);
});
test("short exact results survive a checkpoint with an oversized turn header", async () => {
  const ids = Array.from({ length: 320 }, () => crypto.randomUUID());
  const checkpoint = createTurnCheckpoint(
    f.runtime,
    { current: undefined },
    undefined,
  );
  await checkpoint(
    { runId: "run", toolCallIds: ids, unstartedToolCallIds: ids, results: [] },
    "before_tool_execution",
  );
  const exact = ids.map((tool_call_id) => ({
    type: "tool" as const,
    status: "success" as const,
    tool_call_id,
    tool_return: "done",
  }));
  await checkpoint(
    { results: exact, unstartedToolCallIds: [] },
    "after_tool_execution",
  );
  await f.state.checkpoint();
  await reopen();
  expect(f.turns.read("agent", "conv")?.results).toEqual(exact);
});
test("cold teleport failure materializes its continuation before admission", async () => {
  const evidence = {
    type: "tool" as const,
    status: "success" as const,
    tool_call_id: "effect",
    tool_return: "A".repeat(80000),
  };
  using _stage = await journalTurns(f.state).values.stage([evidence]);
  f.turns.write({
    ...original,
    toolCallIds: ["effect"],
    results: [evidence],
    teleport: {
      teleportId: "move",
      connectionId: "source",
      activeTurn: true,
      ready: true,
      committedRevision: "intent",
      continuation: { approvals: [evidence] },
    },
  });
  await reopen();
  const messages: IncomingMessage[] = [];
  const frames: string[] = [];
  const socket = {
    kind: "local" as const,
    bufferedAmount: 0,
    isOpen: () => true,
    send(data: string) {
      frames.push(data);
    },
  };
  openListenerConnection({
    runtime: f.listener,
    connectionId: "source",
    writer: socket,
    options: {
      connectionId: "source",
      connectionName: "test",
      wsUrl: "ws://localhost",
      deviceId: "test",
      onError() {},
      onConnected() {},
      onDisconnected() {},
    },
  });
  markListenerConnectionInitialized(f.listener, "source");
  await handleTeleportFailure({
    listener: f.listener,
    connectionId: "source",
    socket,
    command: {
      type: "teleport_failed",
      request_id: "req",
      teleport_id: "move",
      runtime: { agent_id: "agent", conversation_id: "conv" },
      error: "failed",
    },
    getOrCreateScopedRuntime: () => f.runtime,
    runDetachedListenerTask: (_, task) => {
      void task();
    },
    processIncomingMessage: async (msg) => {
      messages.push(msg);
    },
  });
  expect(messages[0]?.messages[0]).toMatchObject({
    approvals: [{ tool_return: evidence.tool_return }],
  });
  expect(frames.map((s) => JSON.parse(s).type)).toContain(
    "teleport_failed_ack",
  );
});
test("oversized terminal survives restart, claim, and consumer ACK", async () => {
  const error = "z".repeat(70000);
  const t = f.terminals.put("agent", "conv", {
    type: "turn_finished",
    turn_id: "t",
    stop_reason: "error",
    error,
    terminal_consumer_ids: ["consumer"],
  });
  await reopen();
  expect(f.terminals.claim("agent", "conv", t.id, "conn")?.message.error).toBe(
    error,
  );
  expect(
    f.terminals.acknowledge("agent", "conv", t.id, "conn", "consumer"),
  ).toBe(true);
  await reopen();
  expect(f.terminals.read("agent", "conv")).toBeNull();
});
test("completed cron claims cannot alias a new occurrence in the next process", async () => {
  for (const id of ["task@first", "task@second"]) {
    const log = journalCronLog(f.state);
    f.listener.journalCronOccurrences = log;
    const row = {
      ...scope,
      id,
      taskId: "task",
      at: new Date().toISOString(),
      trigger: "automatic" as const,
      text: id,
    };
    expect(await log.claim([row])).toEqual([id]);
    f.runtime.queueRuntime.enqueue({
      ...scope,
      kind: "cron_prompt",
      source: "cron",
      cronTaskId: "task",
      cronOccurrenceId: id,
      text: id,
    });
    const turn = (await prepareCommittedQueuedTurn(f.runtime))();
    expect(turn?.queuedTurn.messages[0]?.otid).toBe(id);
    const header = f.turns.read("agent", "conv");
    if (!header) throw new Error("Missing cron turn header");
    expect(header.requestOtid).toBe(id);
    expect(header?.durableInputIdentities).toEqual([{ domain: "input", id }]);
    f.turns.write(
      { ...header, pendingSend: undefined, runId: "completed" },
      header?.revision,
    );
    await recover();
    expect(
      f.ledger.entries.get(
        dispositionKey(f.runtime.key, { domain: "input", id }),
      )?.replayCompleted,
    ).toBe(true);
    await reopen();
  }
});

test("recorded recovery cannot retire evidence after a replacement lease finishes", async () => {
  const written = f.turns.write(original);
  const probing = Promise.withResolvers<void>();
  const resumeProbe = Promise.withResolvers<boolean>();
  const recovering = recoverRecordedTurns(
    f.listener,
    {
      store: f.turns,
      terminalStore: f.terminals,
      canRecover: async () => {
        probing.resolve();
        return resumeProbe.promise;
      },
      backend: {
        retrieveAgent: async () => ({}),
        retrieveRun: async () => ({ status: "completed" }),
      } as unknown as Recovery["backend"],
      resume: (async () => ({
        pendingApprovals: [],
      })) as unknown as Recovery["resume"],
      acquireClaim: (async () => ({
        owned: true,
        release: async () => {},
      })) as unknown as Recovery["acquireClaim"],
    },
    scope,
  );
  await probing.promise;
  const replacement = f.runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: "/",
  });
  f.runtime.turnLifecycle.finish(replacement, "end_turn");
  resumeProbe.resolve(true);
  await recovering;
  expect(f.turns.read(scope.agentId, scope.conversationId)?.revision).toBe(
    written.revision,
  );
});

test.each(["desktop:test", "sandbox:test", "sandbox:per-turn"])(
  "restart recovery on %s preserves saved results for the designated owner",
  async (instanceId) => {
    const saved = {
      type: "tool" as const,
      status: "success" as const,
      tool_call_id: "lookup",
      tool_return: "already done",
    };
    const perTurn = instanceId === "sandbox:per-turn";
    f.turns.write({
      ...original,
      recoveryOwner: perTurn ? "sync" : undefined,
      toolCallIds: ["lookup"],
      results: [saved],
    });
    await reopen();
    const { listener, runtime } = f;
    listener.connectionGeneration = "generation-1";
    const socket = {
      kind: "local" as const,
      bufferedAmount: 0,
      isOpen: () => true,
      send() {},
    };
    const connection = openListenerConnection({
      runtime: listener,
      connectionId: connectionOptions.connectionId,
      writer: socket,
      options: connectionOptions,
    });
    const previous = {
      LETTA_LISTENER_INSTANCE_ID: process.env.LETTA_LISTENER_INSTANCE_ID,
      LETTA_MANAGED_CLOUD_RUNTIME: process.env.LETTA_MANAGED_CLOUD_RUNTIME,
      LETTA_LISTENER_TURN_RECOVERY: process.env.LETTA_LISTENER_TURN_RECOVERY,
    };
    const previousBackend = getBackend();
    const resumeData = spyOn(approvals, "getResumeDataFromBackend");
    const status = spyOn(agents, "getAgentRuntimeStatus").mockResolvedValue({
      agent_id: "agent",
      snapshot_at: 0,
      statuses: [
        {
          conversation_id: "conv",
          state: "IDLE",
          loop_state: null,
          active_run_ids: [],
          last_activity_at: 0,
        },
      ],
    });
    try {
      __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
      process.env.LETTA_LISTENER_INSTANCE_ID = instanceId;
      if (perTurn) delete process.env.LETTA_LISTENER_TURN_RECOVERY;
      else process.env.LETTA_LISTENER_TURN_RECOVERY = "sync";
      getSpawnerListenerInstanceId();
      let attempts = 0;
      await restoreConnectionStartup(listener, connection, connectionOptions, {
        startHeartbeat: false,
        emitInitialState: false,
        recoverRecordedWork: (listener, _, scope) =>
          recoverRecordedTurns(
            listener,
            {
              canRecover: async () => {
                attempts++;
                return false;
              },
              scheduleRetry: () => () => {},
            },
            scope,
          ),
      });
      await new Promise((resolve) => setImmediate(resolve));
      if (instanceId === "desktop:test") {
        expect(attempts).toBe(1);
        expect(
          getAppServerInfoResponse("info").capabilities.sync_turn_recovery,
        ).toBeUndefined();
        return;
      }
      listener.scheduleRecordedRecovery?.(scope);
      await new Promise((resolve) => setImmediate(resolve));
      expect(attempts).toBe(0);
      const capabilities = getAppServerInfoResponse("info").capabilities;
      expect(capabilities.turn_recovery_owner).toBe(true);
      expect(capabilities.sync_turn_recovery).toBe(perTurn ? undefined : true);
      expect(f.turns.read("agent", "conv")?.results).toEqual([saved]);
      const backend = new APIBackend();
      backend.retrieveAgent = async () => ({ id: "agent" }) as AgentState;
      const target = { agent_id: "agent", conversation_id: "conv" };
      const approval = {
        toolName: "Lookup",
        toolCallId: "lookup",
        toolArgs: "{}",
      };
      backend.retrieveRun = async () => {
        listener.connectionGeneration = "generation-2";
        return {
          status: "completed",
          stop_reason: "requires_approval",
        } as Awaited<ReturnType<typeof backend.retrieveRun>>;
      };
      __testSetBackend(backend);
      resumeData.mockResolvedValue({
        pendingApproval: approval,
        pendingApprovals: [approval],
        messageHistory: [],
      });
      const sent: IncomingMessage[] = [];
      const other = { ...original, conversationId: "other" };
      f.turns.write(other);
      const resume = () =>
        replaySyncStateForRuntime(listener, socket, target, {
          connectionId: connection.id,
          resumeInterruptedTurn: true,
          externalTools: { hash: "current", tools: [] },
          processIncomingMessage: async (...args) => {
            const [message, transport, owner, , , , lease] = args;
            if (!lease) throw new Error("Missing lease");
            sent.push(message);
            finishListenerTurn(owner, lease, {
              ...scope,
              socket: transport,
              stopReason: "end_turn",
              turnId: "resumed",
              persistTerminalWithoutConsumers: true,
              expectedInterruptedAuthorityRevision: args[10],
              recoveryLineageId: args[12],
              recoveryAuthorityGuard: args[14],
              forgetWork: () => {},
            });
          },
          scheduleWarmupsAfterSync: () => {},
        });
      await expect(resume()).rejects.toThrow();
      await drainJournalExecutors(listener);
      expect(sent).toEqual([]);
      expect(runtime.turnLifecycle.kind).toBe("idle");
      expect(f.turns.read("agent", "conv")?.results).toEqual([saved]);
      await replaySyncStateForRuntime(listener, socket, target, {
        connectionId: connection.id,
        scheduleWarmupsAfterSync: () => {},
      });
      expect(runtime.turnLifecycle.kind).toBe("idle");
      await resume();
      await drainJournalExecutors(listener);
      expect(attempts).toBe(0);
      expect(f.turns.read("agent", "other")).toMatchObject(other);
      expect(sent).toMatchObject([
        { messages: [{ type: "approval", approvals: [saved] }] },
      ]);
      expect(runtime.turnLifecycle.kind).toBe("idle");
      expect(f.turns.read("agent", "conv")).toBeNull();
    } finally {
      status.mockRestore();
      resumeData.mockRestore();
      __testSetBackend(previousBackend);
      __listenerIdentityTestUtils.resetCachedSpawnerIdentity();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);
