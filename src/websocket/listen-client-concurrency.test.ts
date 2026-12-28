import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIError } from "@letta-ai/letta-client/error";
import WebSocket from "ws";
import * as attachedRepositories from "@/agent/attached-repositories";
import type { ResumeData } from "@/agent/check-approval";
import * as memoryPostTurnSync from "@/agent/memory-post-turn-sync";
import { invalidateAttachedRepositoriesCache } from "@/agent/shared-memory-skills";
import { STALE_APPROVAL_RECOVERY_DENIAL_REASON } from "@/agent/turn-recovery-policy";
import { getChannelRegistry } from "@/channels/registry";
import { permissionMode } from "@/permissions/mode";
import type { MessageQueueItem } from "@/queue/queue-runtime";
import { sharedReminderProviders } from "@/reminders/engine";
import { settingsManager } from "@/settings-manager";
import { queueSkillContent } from "@/tools/impl/skill-content-registry";
import { clearTools, loadSpecificTools } from "@/tools/manager";
import {
  __testOverrideSecretsBackend,
  clearSecretsCache,
} from "@/utils/secrets-store";
import { handleSecretsCommand } from "@/websocket/listener/commands/secrets";
import { enqueueInboundUserMessage } from "@/websocket/listener/inbound-queue";
import { startRecoveredApprovalContinuation } from "@/websocket/listener/recovery";
import { clearConversationRuntimeState } from "@/websocket/listener/runtime";
import { injectQueuedSkillContent } from "@/websocket/listener/skill-injection";
import type {
  ConversationRuntime,
  IncomingMessage,
  RecoveredApprovalState,
} from "@/websocket/listener/types";

type MockStream = {
  conversationId: string;
  agentId?: string;
};

type DrainResult = {
  stopReason: string;
  approvals?: Array<{
    toolCallId: string;
    toolName: string;
    toolArgs: string;
  }>;
  apiDurationMs: number;
};

const defaultDrainResult: DrainResult = {
  stopReason: "end_turn",
  approvals: [],
  apiDurationMs: 0,
};

function beginTestTurn(
  runtime: ConversationRuntime,
  options: {
    workingDirectory?: string;
    initialStatus?: Parameters<
      ConversationRuntime["turnLifecycle"]["begin"]
    >[0]["initialStatus"];
  } = {},
) {
  return runtime.turnLifecycle.begin({
    origin: "message",
    workingDirectory: options.workingDirectory ?? "/tmp/test-worktree",
    ...(options.initialStatus ? { initialStatus: options.initialStatus } : {}),
  });
}

const sendMessageStreamCalls: Array<{
  conversationId: string;
  messages: unknown[];
  opts?: {
    agentId?: string;
    preparedToolContext?: {
      clientTools: Array<{ name: string }>;
      loadedToolNames: string[];
    };
  };
}> = [];
const sendMessageStreamMock = mock(
  async (
    conversationId: string,
    messages: unknown[],
    opts?: {
      agentId?: string;
      preparedToolContext?: {
        clientTools: Array<{ name: string }>;
        loadedToolNames: string[];
      };
    },
  ): Promise<MockStream> => {
    sendMessageStreamCalls.push({ conversationId, messages, opts });
    return {
      conversationId,
      agentId: opts?.agentId,
    };
  },
);
const getStreamToolContextIdMock = mock(() => null);
const drainHandlers = new Map<
  string,
  (abortSignal?: AbortSignal) => Promise<DrainResult>
>();
const drainStreamWithResumeMock = mock(
  async (
    stream: MockStream,
    _buffers: unknown,
    _refresh: () => void,
    abortSignal?: AbortSignal,
  ) => {
    const handler = drainHandlers.get(stream.conversationId);
    if (handler) {
      return handler(abortSignal);
    }
    return defaultDrainResult;
  },
);
const agentModelById = new Map<string, string>();
const conversationModelById = new Map<string, string | null>();
const retrieveAgentMock = mock(async (agentId: string) => ({
  id: agentId,
  model: agentModelById.get(agentId) ?? "anthropic/claude-sonnet-4",
}));
const retrieveConversationMock = mock(async (conversationId: string) => ({
  id: conversationId,
  model: conversationModelById.get(conversationId) ?? null,
  in_context_message_ids: ["msg-recovered-approval"],
}));
const retrieveMessageMock = mock(async () => [
  {
    id: "msg-recovered-approval",
    message_type: "approval_request_message",
    tool_calls: [] as Array<{
      tool_call_id: string;
      name: string;
      arguments: string;
    }>,
  },
]);
const listAgentMessagesMock = mock(async () => ({
  getPaginatedItems: () => [],
}));
const cancelConversationMock = mock(async (_conversationId: string) => {});
const retrieveRunDefault = async (runId: string) => ({
  id: runId,
  status: "completed",
});
const retrieveRunMock = mock(retrieveRunDefault);
const conversationMessagesStreamMock = mock(
  async (
    conversationId: string,
    _params?: {
      agent_id?: string;
      otid?: string;
      starting_after?: number;
      batch_size?: number;
    },
    _options?: {
      signal?: AbortSignal;
    },
  ): Promise<MockStream & AsyncIterable<never>> => ({
    conversationId,
    [Symbol.asyncIterator]: async function* () {},
  }),
);
const getClientMock = mock(async () => ({
  agents: {
    retrieve: retrieveAgentMock,
    messages: {
      list: listAgentMessagesMock,
    },
  },
  conversations: {
    retrieve: retrieveConversationMock,
    cancel: cancelConversationMock,
    messages: {
      stream: conversationMessagesStreamMock,
    },
  },
  messages: {
    retrieve: retrieveMessageMock,
  },
  runs: {
    retrieve: retrieveRunMock,
  },
}));
const getResumeDataMock = mock(
  async (): Promise<ResumeData> => ({
    pendingApproval: null,
    pendingApprovals: [],
    messageHistory: [],
  }),
);
const classifyApprovalsMock = mock(async () => ({
  autoAllowed: [],
  autoDenied: [],
  needsUserInput: [],
}));
const executeApprovalBatchMock = mock(async () => []);
const fetchRunErrorDetailMock = mock(async () => null);
const realStreamModule = await import("@/cli/helpers/stream");
const realDrainStreamWithResume = realStreamModule.drainStreamWithResume;
const realAgentMessageModule = await import("@/agent/message");
const realSendMessageStream = realAgentMessageModule.sendMessageStream;
const realGetStreamToolContextId =
  realAgentMessageModule.getStreamToolContextId;
const realApprovalClassificationModule = await import(
  "@/cli/helpers/approval-classification"
);
const realClassifyApprovals =
  realApprovalClassificationModule.classifyApprovals;
const realApprovalExecutionModule = await import("@/agent/approval-execution");
const realExecuteApprovalBatch =
  realApprovalExecutionModule.executeApprovalBatch;
const realApprovalRecoveryModule = await import("@/agent/approval-recovery");
const realFetchRunErrorDetail = realApprovalRecoveryModule.fetchRunErrorDetail;

mock.module("../agent/message", () => ({
  sendMessageStream: sendMessageStreamMock,
  getStreamToolContextId: getStreamToolContextIdMock,
  getStreamRequestContext: () => undefined,
  getStreamRequestStartTime: () => undefined,
  buildConversationMessagesCreateRequestBody: (
    conversationId: string,
    messages: unknown[],
    opts?: { agentId?: string; streamTokens?: boolean; background?: boolean },
    clientTools?: unknown[],
    clientSkills?: unknown[],
  ) => ({
    messages,
    streaming: true,
    stream_tokens: opts?.streamTokens ?? true,
    include_pings: true,
    background: opts?.background ?? true,
    client_skills: clientSkills ?? [],
    client_tools: clientTools ?? [],
    include_compaction_messages: true,
    ...(conversationId === "default" && opts?.agentId
      ? { agent_id: opts.agentId }
      : {}),
  }),
}));

mock.module("../cli/helpers/stream", () => ({
  ...realStreamModule,
  drainStreamWithResume: drainStreamWithResumeMock,
}));

mock.module("../backend/api/client", () => ({
  getClient: getClientMock,
  getServerUrl: () => "https://example.test",
  clearLastSDKDiagnostic: () => {},
  consumeLastSDKDiagnostic: () => null,
}));

mock.module("../cli/helpers/approval-classification", () => ({
  classifyApprovals: classifyApprovalsMock,
}));

mock.module("../agent/approval-execution", () => ({
  executeApprovalBatch: executeApprovalBatchMock,
}));

mock.module("../agent/approval-recovery", () => ({
  fetchRunErrorDetail: fetchRunErrorDetailMock,
}));

const listenClientModule = await import("@/websocket/listen-client");
const { sendApprovalContinuationWithRetry } = await import(
  "@/websocket/listener/send"
);
const { __listenClientTestUtils } = listenClientModule;

class MockSocket {
  readyState: number;
  sentPayloads: string[] = [];

  constructor(readyState: number = WebSocket.OPEN) {
    this.readyState = readyState;
  }

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  close(): void {}

  removeAllListeners(): this {
    return this;
  }
}

function makeConversationBusyError(): APIError {
  return new APIError(
    409,
    {
      error: {
        detail:
          "Cannot send a new message: Another request is currently being processed for this conversation.",
      },
    },
    undefined,
    new Headers(),
  );
}

function createDeferredDrain() {
  let resolve!: (value: DrainResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<DrainResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number = process.platform === "win32" ? 20_000 : 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for test condition after ${timeoutMs}ms`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function makeIncomingMessage(
  agentId: string,
  conversationId: string,
  text: string,
) {
  return {
    type: "message" as const,
    agentId,
    conversationId,
    messages: [{ role: "user" as const, content: text }],
  };
}

function createRuntime(
  agentId: string,
  conversationId: string,
  scoped = false,
) {
  const listener = __listenClientTestUtils.createListenerRuntime();
  const getRuntime = scoped
    ? __listenClientTestUtils.getOrCreateScopedRuntime
    : __listenClientTestUtils.getOrCreateConversationRuntime;
  return { listener, runtime: getRuntime(listener, agentId, conversationId) };
}

function makeRecoveredApprovalState(params: {
  agentId: string;
  conversationId: string;
  toolCallId: string;
  toolName: string;
  toolArgs: string;
}): RecoveredApprovalState {
  const approval = {
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    toolArgs: params.toolArgs,
  };
  return {
    agentId: params.agentId,
    conversationId: params.conversationId,
    autoDecisions: [
      { type: "deny", approval, reason: STALE_APPROVAL_RECOVERY_DENIAL_REASON },
    ],
    allApprovals: [approval],
  };
}

const origSessionContext = sharedReminderProviders["session-context"];
const origAgentInfo = sharedReminderProviders["agent-info"];
const originalGetLocalProjectSettings = settingsManager.getLocalProjectSettings;
const originalGetSettings = settingsManager.getSettings;
const originalTranscriptRoot = process.env.LETTA_TRANSCRIPT_ROOT;
let testTranscriptRoot: string | null = null;
describe("listen-client multi-worker concurrency", () => {
  let repositoryListSpy: ReturnType<typeof spyOn>;
  let repositorySyncSpy: ReturnType<typeof spyOn>;
  beforeEach(async () => {
    invalidateAttachedRepositoriesCache();
    repositoryListSpy = spyOn(
      attachedRepositories,
      "listAttachedAgentRepositories",
    ).mockResolvedValue([]);
    repositorySyncSpy = spyOn(
      memoryPostTurnSync,
      "syncAttachedRepositoriesAfterTurn",
    ).mockResolvedValue([]);
    testTranscriptRoot = await mkdtemp(join(tmpdir(), "letta-listen-"));
    process.env.LETTA_TRANSCRIPT_ROOT = testTranscriptRoot;
    sharedReminderProviders["session-context"] = async () => null;
    sharedReminderProviders["agent-info"] = async () => null;
    (settingsManager as typeof settingsManager).getSettings = (() =>
      ({
        memoryReminderInterval: null,
      }) as ReturnType<
        typeof settingsManager.getSettings
      >) as typeof settingsManager.getSettings;
    (settingsManager as typeof settingsManager).getLocalProjectSettings = () =>
      ({}) as ReturnType<typeof settingsManager.getLocalProjectSettings>;
    queueSkillContent("__test-cleanup__", "__test-cleanup__");
    injectQueuedSkillContent([]);
    agentModelById.clear();
    conversationModelById.clear();
    clearTools();
    permissionMode.reset();
    sendMessageStreamMock.mockClear();
    sendMessageStreamCalls.length = 0;
    getStreamToolContextIdMock.mockClear();
    drainStreamWithResumeMock.mockClear();
    getClientMock.mockClear();
    retrieveAgentMock.mockClear();
    retrieveConversationMock.mockClear();
    retrieveMessageMock.mockClear();
    listAgentMessagesMock.mockClear();
    retrieveRunMock.mockClear();
    retrieveRunMock.mockImplementation(retrieveRunDefault);
    getResumeDataMock.mockClear();
    classifyApprovalsMock.mockClear();
    executeApprovalBatchMock.mockClear();
    cancelConversationMock.mockClear();
    conversationMessagesStreamMock.mockClear();
    fetchRunErrorDetailMock.mockClear();
    drainHandlers.clear();
    __listenClientTestUtils.setActiveRuntime(null);
  });
  afterEach(() => {
    repositoryListSpy.mockRestore();
    repositorySyncSpy.mockRestore();
    sharedReminderProviders["session-context"] = origSessionContext;
    sharedReminderProviders["agent-info"] = origAgentInfo;
    (settingsManager as typeof settingsManager).getSettings =
      originalGetSettings;
    (settingsManager as typeof settingsManager).getLocalProjectSettings =
      originalGetLocalProjectSettings;
    __testOverrideSecretsBackend(null);
    clearSecretsCache("agent-secret-payload");
    clearTools();
  });
  afterEach(async () => {
    if (originalTranscriptRoot === undefined) {
      delete process.env.LETTA_TRANSCRIPT_ROOT;
    } else {
      process.env.LETTA_TRANSCRIPT_ROOT = originalTranscriptRoot;
    }
    if (testTranscriptRoot) {
      await rm(testTranscriptRoot, { recursive: true, force: true });
      testTranscriptRoot = null;
    }
  });
  afterEach(() => {
    permissionMode.reset();
    __listenClientTestUtils.setActiveRuntime(null);
  });
  afterEach(async () => {
    const registry = getChannelRegistry();
    if (registry) {
      await registry.stopAll();
    }
  });

  afterAll(() => {
    classifyApprovalsMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: real implementations have wider signatures than the narrow zero-arg mocks
    (classifyApprovalsMock as any).mockImplementation(realClassifyApprovals);
    executeApprovalBatchMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    (executeApprovalBatchMock as any).mockImplementation(
      realExecuteApprovalBatch,
    );
    fetchRunErrorDetailMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    (fetchRunErrorDetailMock as any).mockImplementation(
      realFetchRunErrorDetail,
    );
    sendMessageStreamMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    (sendMessageStreamMock as any).mockImplementation(realSendMessageStream);
    getStreamToolContextIdMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    (getStreamToolContextIdMock as any).mockImplementation(
      realGetStreamToolContextId,
    );
    drainStreamWithResumeMock.mockReset();
    // biome-ignore lint/suspicious/noExplicitAny: see above
    (drainStreamWithResumeMock as any).mockImplementation(
      realDrainStreamWithResume,
    );
    mock.restore();
  });

  test("processes simultaneous turns for two named conversations under one agent", async () => {
    const { listener, runtime: runtimeA } = createRuntime("agent-1", "conv-a");
    const runtimeB = __listenClientTestUtils.getOrCreateConversationRuntime(
      listener,
      "agent-1",
      "conv-b",
    );
    const socket = new MockSocket();
    const drainA = createDeferredDrain();
    const drainB = createDeferredDrain();
    drainHandlers.set("conv-a", () => drainA.promise);
    drainHandlers.set("conv-b", () => drainB.promise);

    const turnA = __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage("agent-1", "conv-a", "hello a"),
      socket as unknown as WebSocket,
      runtimeA,
    );
    const turnB = __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage("agent-1", "conv-b", "hello b"),
      socket as unknown as WebSocket,
      runtimeB,
    );

    await waitFor(() => sendMessageStreamMock.mock.calls.length === 2);

    expect(runtimeA.isProcessing).toBe(true);
    expect(runtimeB.isProcessing).toBe(true);
    expect(__listenClientTestUtils.getListenerStatus(listener)).toBe(
      "processing",
    );
    expect(
      sendMessageStreamMock.mock.calls.map((call) => call[0]).sort(),
    ).toEqual(["conv-a", "conv-b"]);

    drainB.resolve(defaultDrainResult);
    await turnB;
    expect(runtimeB.isProcessing).toBe(false);
    expect(runtimeA.isProcessing).toBe(true);

    drainA.resolve(defaultDrainResult);
    await turnA;
    expect(runtimeA.isProcessing).toBe(false);
    expect(__listenClientTestUtils.getListenerStatus(listener)).toBe("idle");
  });

  test("keeps default conversations separate for different agents during concurrent turns", async () => {
    const { listener, runtime: runtimeA } = createRuntime("agent-a", "default");
    const runtimeB = __listenClientTestUtils.getOrCreateConversationRuntime(
      listener,
      "agent-b",
      "default",
    );
    const socket = new MockSocket();

    await Promise.all([
      __listenClientTestUtils.handleIncomingMessage(
        makeIncomingMessage("agent-a", "default", "from a"),
        socket as unknown as WebSocket,
        runtimeA,
      ),
      __listenClientTestUtils.handleIncomingMessage(
        makeIncomingMessage("agent-b", "default", "from b"),
        socket as unknown as WebSocket,
        runtimeB,
      ),
    ]);

    expect(sendMessageStreamMock.mock.calls).toHaveLength(2);
    expect(sendMessageStreamMock.mock.calls.map((call) => call[0])).toEqual([
      "default",
      "default",
    ]);

    const agentACall = sendMessageStreamMock.mock.calls.find(
      (call) => call[2]?.agentId === "agent-a",
    );
    const agentBCall = sendMessageStreamMock.mock.calls.find(
      (call) => call[2]?.agentId === "agent-b",
    );

    expect(agentACall?.[2]).toMatchObject({
      agentId: "agent-a",
    });
    expect(agentBCall?.[2]).toMatchObject({
      agentId: "agent-b",
    });
  });

  test("prepares isolated tool snapshots for concurrent mixed-provider turns", async () => {
    await loadSpecificTools(["Edit"]);
    agentModelById.set("agent-openai", "openai/gpt-5.3-codex");
    agentModelById.set("agent-anthropic", "anthropic/claude-sonnet-4");

    const { listener, runtime: runtimeOpenAI } = createRuntime(
      "agent-openai",
      "conv-openai",
    );
    const runtimeAnthropic =
      __listenClientTestUtils.getOrCreateConversationRuntime(
        listener,
        "agent-anthropic",
        "conv-anthropic",
      );
    const socket = new MockSocket();
    const drainOpenAI = createDeferredDrain();
    const drainAnthropic = createDeferredDrain();
    drainHandlers.set("conv-openai", () => drainOpenAI.promise);
    drainHandlers.set("conv-anthropic", () => drainAnthropic.promise);

    const openAITurn = __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage("agent-openai", "conv-openai", "codex turn"),
      socket as unknown as WebSocket,
      runtimeOpenAI,
    );
    const anthropicTurn = __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage(
        "agent-anthropic",
        "conv-anthropic",
        "anthropic turn",
      ),
      socket as unknown as WebSocket,
      runtimeAnthropic,
    );

    await waitFor(() => sendMessageStreamCalls.length === 2);

    const openAICall = sendMessageStreamCalls.find(
      (call) => call.conversationId === "conv-openai",
    );
    const anthropicCall = sendMessageStreamCalls.find(
      (call) => call.conversationId === "conv-anthropic",
    );

    const openAITools =
      openAICall?.opts?.preparedToolContext?.clientTools.map(
        (tool) => tool.name,
      ) ?? [];
    const anthropicTools =
      anthropicCall?.opts?.preparedToolContext?.clientTools.map(
        (tool) => tool.name,
      ) ?? [];

    expect(openAITools).toContain("ApplyPatch");
    expect(openAITools).not.toContain("Edit");
    expect(anthropicTools).toContain("Edit");
    expect(anthropicTools).not.toContain("ApplyPatch");
    expect(openAICall?.opts?.preparedToolContext?.loadedToolNames).toContain(
      "ApplyPatch",
    );
    expect(anthropicCall?.opts?.preparedToolContext?.loadedToolNames).toContain(
      "Edit",
    );
    expect(runtimeOpenAI.currentLoadedTools).toContain("ApplyPatch");
    expect(runtimeAnthropic.currentLoadedTools).toContain("Edit");

    drainOpenAI.resolve(defaultDrainResult);
    drainAnthropic.resolve(defaultDrainResult);
    await Promise.all([openAITurn, anthropicTurn]);
  });

  test("cancelling one conversation runtime does not cancel another", async () => {
    const { listener, runtime: runtimeA } = createRuntime("agent-1", "conv-a");
    const runtimeB = __listenClientTestUtils.getOrCreateConversationRuntime(
      listener,
      "agent-1",
      "conv-b",
    );

    const leaseA = beginTestTurn(runtimeA);
    const leaseB = beginTestTurn(runtimeB);
    runtimeA.turnLifecycle.requestCancellation({ cause: "explicit_user" });

    expect(leaseA.signal.aborted).toBe(true);
    expect(leaseB.signal.aborted).toBe(false);
    expect(runtimeB.cancelRequested).toBe(false);
  });

  test("recovered denial continuation does not leak across conversation scopes", async () => {
    const { listener, runtime: runtimeA } = createRuntime(
      "agent-1",
      "conv-a",
      true,
    );
    const runtimeB = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-b",
    );

    runtimeA.recoveredApprovalState = makeRecoveredApprovalState({
      agentId: "agent-1",
      conversationId: "conv-a",
      toolCallId: "call-a",
      toolName: "Bash",
      toolArgs: "{}",
    });

    const loopStatusA = __listenClientTestUtils.buildLoopStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-a",
    });
    const loopStatusB = __listenClientTestUtils.buildLoopStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-b",
    });
    const deviceStatusA = __listenClientTestUtils.buildDeviceStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-a",
    });
    const deviceStatusB = __listenClientTestUtils.buildDeviceStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-b",
    });

    expect(loopStatusA.status).toBe("WAITING_ON_INPUT");
    expect(loopStatusB.status).toBe("WAITING_ON_INPUT");
    expect(deviceStatusA.pending_control_requests).toHaveLength(0);
    expect(deviceStatusB.pending_control_requests).toHaveLength(0);
    const processTurn = mock(
      async (
        message: IncomingMessage,
        _socket: unknown,
        ownerRuntime: ConversationRuntime,
        _onStatusChange: unknown,
        _connectionId: unknown,
        _batchId: unknown,
        lease?: Parameters<ConversationRuntime["turnLifecycle"]["finish"]>[0],
      ) => {
        expect(message.agentId).toBe("agent-1");
        expect(message.conversationId).toBe("conv-a");
        expect(ownerRuntime).toBe(runtimeA);
        expect(runtimeB.turnLifecycle.kind).toBe("idle");
        expect(runtimeB.recoveredApprovalState).toBeNull();
        if (lease) ownerRuntime.turnLifecycle.finish(lease, "end_turn");
      },
    );
    expect(
      await startRecoveredApprovalContinuation(
        runtimeA,
        new MockSocket() as unknown as WebSocket,
        processTurn,
      ),
    ).toBe(true);
    expect(processTurn).toHaveBeenCalledTimes(1);
    expect(runtimeA.recoveredApprovalState).toBeNull();
    expect(
      await startRecoveredApprovalContinuation(
        runtimeB,
        new MockSocket() as unknown as WebSocket,
        processTurn,
      ),
    ).toBe(false);
    expect(processTurn).toHaveBeenCalledTimes(1);
  });

  test("interrupt-queue approval continuation appends skill content as trailing user message", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    __listenClientTestUtils.setActiveRuntime(listener);
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-int",
    );
    const socket = new MockSocket();
    runtime.pendingInterruptedResults = [
      {
        type: "approval",
        tool_call_id: "call-int",
        approve: false,
        reason: "Interrupted by user",
      },
    ] as never;
    runtime.pendingInterruptedContext = {
      cause: "explicit_user",
      agentId: "agent-1",
      conversationId: "conv-int",
      continuationEpoch: runtime.continuationEpoch,
    };
    runtime.pendingInterruptedToolCallIds = ["call-int"];

    queueSkillContent(
      "call-int",
      "<searching-messages>interrupt path skill content</searching-messages>",
    );

    await __listenClientTestUtils.handleIncomingMessage(
      {
        type: "message",
        agentId: "agent-1",
        conversationId: "conv-int",
        messages: [],
      } as unknown as IncomingMessage,
      socket as unknown as WebSocket,
      runtime,
    );

    expect(sendMessageStreamMock.mock.calls.length).toBeGreaterThan(0);
    const firstSendMessages = sendMessageStreamMock.mock.calls[0]?.[1] as
      | Array<Record<string, unknown>>
      | undefined;

    expect(firstSendMessages).toHaveLength(3);
    expect(firstSendMessages?.[0]).toMatchObject({
      type: "approval",
      approvals: [
        {
          tool_call_id: "call-int",
          approve: false,
          reason: "Interrupted by user",
        },
      ],
    });
    expect(firstSendMessages?.[2]).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "<searching-messages>interrupt path skill content</searching-messages>",
        },
      ],
      otid: expect.any(String),
    });
  });

  test("sync replay suppresses recovered approvals when interrupted cache is active", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    __listenClientTestUtils.setActiveRuntime(listener);
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-sync",
    );

    runtime.pendingInterruptedResults = [
      {
        type: "approval",
        tool_call_id: "call-sync",
        approve: false,
        reason: "User interrupted the stream",
      },
    ] as never;
    runtime.pendingInterruptedContext = {
      agentId: "agent-1",
      conversationId: "conv-sync",
      continuationEpoch: runtime.continuationEpoch,
    };
    runtime.pendingInterruptedToolCallIds = null;
    runtime.recoveredApprovalState = makeRecoveredApprovalState({
      agentId: "agent-1",
      conversationId: "conv-sync",
      toolCallId: "call-sync",
      toolName: "Bash",
      toolArgs: '{"command":"sleep 300"}',
    });
    beginTestTurn(runtime, { initialStatus: "WAITING_ON_APPROVAL" });
    getResumeDataMock.mockClear();
    retrieveAgentMock.mockClear();

    await __listenClientTestUtils.recoverApprovalStateForSync(runtime, {
      agent_id: "agent-1",
      conversation_id: "conv-sync",
    });

    expect(retrieveAgentMock).not.toHaveBeenCalled();
    expect(getResumeDataMock).not.toHaveBeenCalled();
    expect(runtime.recoveredApprovalState).toBeNull();

    const deviceStatus = __listenClientTestUtils.buildDeviceStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-sync",
    });
    const loopStatus = __listenClientTestUtils.buildLoopStatus(listener, {
      agent_id: "agent-1",
      conversation_id: "conv-sync",
    });

    expect(deviceStatus.pending_control_requests).toEqual([]);
    expect(loopStatus.status).toBe("WAITING_ON_INPUT");
    expect(loopStatus.active_run_ids).toEqual([]);
  });

  test("change_device_state command holds queued input until the tracked command completes", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    __listenClientTestUtils.setActiveRuntime(listener);
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-a",
    );
    const socket = new MockSocket();
    const processedTurns: string[] = [];

    const queueInput = {
      kind: "message",
      source: "user",
      content: "queued during command",
      clientMessageId: "cm-command",
      agentId: "agent-1",
      conversationId: "conv-a",
    } satisfies Omit<MessageQueueItem, "id" | "enqueuedAt">;
    const item = runtime.queueRuntime.enqueue(queueInput);
    if (!item) {
      throw new Error("Expected queued item to be created");
    }
    runtime.queuedMessagesByItemId.set(
      item.id,
      makeIncomingMessage("agent-1", "conv-a", "queued during command"),
    );

    let releaseCommand!: () => void;
    const commandHold = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });
    const processQueuedTurn = async (
      queuedTurn: IncomingMessage,
      _dequeuedBatch: unknown,
    ) => {
      processedTurns.push(queuedTurn.conversationId ?? "default");
    };

    const commandPromise = __listenClientTestUtils.handleChangeDeviceStateInput(
      listener,
      {
        command: {
          type: "change_device_state",
          runtime: { agent_id: "agent-1", conversation_id: "conv-a" },
          payload: { cwd: "/tmp/next" },
        },
        socket: socket as unknown as WebSocket,
        opts: {},
        processQueuedTurn,
      },
      {
        handleCwdChange: async () => {
          await commandHold;
        },
      },
    );

    await waitFor(() => runtime.loopStatus === "EXECUTING_COMMAND");

    __listenClientTestUtils.scheduleQueuePump(
      runtime,
      socket as unknown as WebSocket,
      {} as never,
      processQueuedTurn,
    );

    await waitFor(
      () =>
        runtime.queueRuntime.length === 1 &&
        !runtime.queuePumpScheduled &&
        !runtime.queuePumpActive,
    );

    expect(processedTurns).toEqual([]);
    expect(runtime.queueRuntime.length).toBe(1);
    expect(runtime.loopStatus).toBe("EXECUTING_COMMAND");

    releaseCommand();
    await commandPromise;

    await waitFor(
      () => processedTurns.length === 1 && runtime.queueRuntime.length === 0,
    );

    expect(processedTurns).toEqual(["conv-a"]);
    expect(runtime.loopStatus).toBe("WAITING_ON_INPUT");
    expect(runtime.queuedMessagesByItemId.size).toBe(0);
  });

  test("disconnect cleanup lets an actual approval owner release and drain a follow-up", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    __listenClientTestUtils.setActiveRuntime(listener);
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-1",
      "conv-reset",
    );
    const socket = new MockSocket();
    const resetApproval = {
      toolCallId: "call-reset",
      toolName: "Bash",
      toolArgs: '{"command":"pwd"}',
    };
    let drainCount = 0;
    drainHandlers.set("conv-reset", async () => {
      drainCount += 1;
      return drainCount === 1
        ? {
            stopReason: "requires_approval",
            approvals: [resetApproval],
            apiDurationMs: 0,
          }
        : defaultDrainResult;
    });
    classifyApprovalsMock.mockResolvedValueOnce({
      autoAllowed: [],
      autoDenied: [],
      needsUserInput: [
        {
          approval: resetApproval,
          parsedArgs: { command: "pwd" },
          context: null,
        },
      ],
    } as never);

    const owner = __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage("agent-1", "conv-reset", "first"),
      socket as unknown as WebSocket,
      runtime,
    );
    await waitFor(() => runtime.pendingApprovalResolvers.size === 1);
    clearConversationRuntimeState(runtime);
    await owner;

    enqueueInboundUserMessage(
      runtime,
      makeIncomingMessage("agent-1", "conv-reset", "follow up"),
    );
    __listenClientTestUtils.scheduleQueuePump(
      runtime,
      socket as unknown as WebSocket,
      {} as never,
      (queuedTurn, batch) =>
        __listenClientTestUtils.handleIncomingMessage(
          queuedTurn,
          socket as unknown as WebSocket,
          runtime,
          undefined,
          undefined,
          batch.batchId,
        ),
    );
    await runtime.messageQueue;

    expect(JSON.stringify(sendMessageStreamMock.mock.calls[1]?.[1])).toContain(
      "follow up",
    );
  });

  test("secret_apply refreshes the next user payload for the same conversation", async () => {
    const agentId = "agent-secret-payload";
    const conversationId = "conv-secret-payload";
    const { listener, runtime } = createRuntime(agentId, conversationId);
    const socket = new MockSocket();
    let serverSecrets: Record<string, string> = {};
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async () =>
        Object.entries(serverSecrets).map(([key, value]) => ({
          key,
          value,
        })),
      updateAgent: async (_agentId, body) => {
        serverSecrets = { ...body.secrets };
      },
    });

    await __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage(agentId, conversationId, "before secret"),
      socket as unknown as WebSocket,
      runtime,
    );

    const firstPayload = sendMessageStreamCalls[0]?.messages;
    expect(JSON.stringify(firstPayload)).not.toContain("PLAYGROUND_AGENT_ID");

    const tasks: Promise<void>[] = [];
    handleSecretsCommand(
      {
        type: "secret_apply",
        request_id: "secret-payload-apply",
        agent_id: agentId,
        set: { PLAYGROUND_AGENT_ID: "agent-playground" },
        unset: [],
      },
      {
        socket: socket as unknown as WebSocket,
        runtime: listener,
        safeSocketSend: () => true,
        runDetachedListenerTask: (_name, task) => {
          tasks.push(task());
        },
      },
    );
    await Promise.all(tasks);
    expect(runtime.reminderState.pendingSecretsInfoRefresh).toBe(true);
    expect(runtime.reminderState.hasSentSecretsInfo).toBe(false);

    await __listenClientTestUtils.handleIncomingMessage(
      makeIncomingMessage(agentId, conversationId, "after secret"),
      socket as unknown as WebSocket,
      runtime,
    );
    expect(runtime.reminderState.lastSentSecretNamesKey).toBe(
      "PLAYGROUND_AGENT_ID",
    );

    const secondPayload = sendMessageStreamCalls[1]?.messages;
    const payloadText = JSON.stringify(secondPayload);
    expect(payloadText).toContain("The agent secrets were updated");
    expect(payloadText).toContain("$PLAYGROUND_AGENT_ID");
    expect(payloadText).toContain("after secret");
  });

  test("approval continuation 409 resumes via conversations stream with approval otid", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-409-approval",
      "conv-409-approval",
    );
    const socket = new MockSocket();

    // biome-ignore lint/suspicious/noExplicitAny: mock method access
    (classifyApprovalsMock as any).mockResolvedValueOnce({
      autoAllowed: [
        {
          approval: {
            toolCallId: "tool-1",
            toolName: "Read",
            toolArgs: "{}",
          },
          parsedArgs: {},
          permission: { allowed: true, reason: "auto" },
          denyReason: null,
        },
      ],
      autoDenied: [],
      needsUserInput: [],
    });

    executeApprovalBatchMock.mockResolvedValueOnce([
      {
        type: "tool",
        toolCallId: "tool-1",
        toolName: "Read",
        toolArgs: "{}",
        result: "ok",
        approved: true,
      },
    ] as never);

    sendMessageStreamMock.mockRejectedValueOnce(makeConversationBusyError());

    const pending = { toolCallId: "tool-1", toolName: "Read", toolArgs: "{}" };
    const r = {
      pendingApproval: pending,
      pendingApprovals: [pending],
      messageHistory: [],
    };
    getResumeDataMock.mockResolvedValueOnce(r).mockResolvedValueOnce(r);

    const parentAbortController = new AbortController();
    const turnLease = runtime.turnLifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/test-worktree",
      abortController: parentAbortController,
    });

    const result = await __listenClientTestUtils.resolveStaleApprovals(
      runtime,
      socket as unknown as WebSocket,
      turnLease,
      {
        getResumeData: getResumeDataMock,
      },
    );

    expect(result?.stopReason).toBe("end_turn");
    expect(sendMessageStreamMock).toHaveBeenCalledTimes(1);
    await waitFor(() => conversationMessagesStreamMock.mock.calls.length >= 1);

    const firstCall = conversationMessagesStreamMock.mock.calls[0];
    expect(firstCall?.[0]).toBe("conv-409-approval");
    expect(firstCall?.[1]).toMatchObject({
      otid: expect.any(String),
      starting_after: 0,
      batch_size: 1000,
    });
    expect(firstCall?.[2]).toMatchObject({
      signal: expect.any(AbortSignal),
    });
    expect(firstCall?.[2]?.signal).not.toBe(parentAbortController.signal);
  });

  test("approval continuation waits for reported blocking run to settle", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    const runtime = __listenClientTestUtils.getOrCreateScopedRuntime(
      listener,
      "agent-blocking-run",
      "conv-blocking-run",
    );
    const socket = new MockSocket();
    const turnLease = beginTestTurn(runtime);
    const blockingRunId = "run-blocking-123";

    sendMessageStreamMock.mockRejectedValueOnce(
      new APIError(
        409,
        {
          error: {
            detail: `Cannot send a new message: Another request (run_id=${blockingRunId}) is currently being processed for this conversation. Please wait for it to complete.`,
          },
        },
        undefined,
        new Headers(),
      ),
    );
    conversationMessagesStreamMock.mockRejectedValueOnce(
      new Error("resume unavailable"),
    );

    let pollCount = 0;
    retrieveRunMock.mockImplementation(async (runId: string) => {
      pollCount += 1;
      return {
        id: runId,
        status: pollCount >= 5 ? "completed" : "running",
      };
    });

    const originalSetTimeout = globalThis.setTimeout;
    type SetTimeoutParams = Parameters<typeof setTimeout>;
    globalThis.setTimeout = ((
      handler: SetTimeoutParams[0],
      _timeout?: SetTimeoutParams[1],
      ...args: unknown[]
    ) => originalSetTimeout(handler, 0, ...args)) as typeof setTimeout;
    try {
      const stream = await sendApprovalContinuationWithRetry(
        "conv-blocking-run",
        [
          {
            type: "approval",
            approvals: [],
            otid: "approval-otid-blocking-run",
          },
        ],
        {
          agentId: "agent-blocking-run",
          streamTokens: true,
          background: true,
        },
        socket as unknown as WebSocket,
        runtime,
        turnLease,
      );

      expect(stream.kind).toBe("stream");
      if (stream.kind !== "stream") {
        throw new Error("Expected approval continuation stream");
      }
      expect(stream.stream as unknown as MockStream).toEqual({
        conversationId: "conv-blocking-run",
        agentId: "agent-blocking-run",
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }

    expect(retrieveRunMock).toHaveBeenCalledTimes(5);
    expect(retrieveRunMock.mock.calls.map((call) => call[0])).toEqual(
      Array(5).fill(blockingRunId),
    );
    expect(sendMessageStreamMock).toHaveBeenCalledTimes(2);
  });
});
