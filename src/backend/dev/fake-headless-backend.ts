import { APIUserAbortError } from "@letta-ai/letta-client/core/error";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { AgentState } from "@letta-ai/letta-client/resources/agents/agents";
import type {
  LettaStreamingResponse,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { Conversation } from "@letta-ai/letta-client/resources/conversations/conversations";
import { mapModelHandleToLlmConfigPatch } from "@/agent/model-handles";
import type {
  Backend,
  BackendCapabilities,
  ConversationCreateBody,
  ConversationMessageCreateBody,
  ConversationMessageListBody,
  ConversationMessageStreamBody,
  ConversationResumeTail,
  ConversationResumeTailOptions,
  RunMessageStreamBody,
} from "@/backend/backend";
import { ConversationBusyError } from "@/backend/conversation-busy";
import { localConversationKey } from "@/backend/local/local-conversation-key";
import {
  LocalBackendNotFoundError,
  LocalStore,
  type LocalStoreOptions,
} from "@/backend/local/local-store";
import { isLocalStateChunkOnly } from "@/backend/local/local-stream-chunks";
import type { LocalAgentRecord } from "@/backend/local/local-types";
import { TURN_DID_NOT_COMPLETE } from "@/constants";
import { isRecord } from "@/utils/type-guards";
import {
  DeterministicPongExecutor,
  type HeadlessTurnExecutor,
} from "./headless-turn-executor";
import {
  type LocalProviderErrorInfo,
  normalizeLocalProviderError,
} from "./local-provider-errors";

function createPage<T>(items: T[]) {
  return {
    getPaginatedItems: () => items,
  };
}

function timestampForRun(sequence: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString();
}

function runStopReason(chunk: LettaStreamingResponse): string | undefined {
  if (chunk.message_type !== "stop_reason") return undefined;
  const stopReason = (chunk as { stop_reason?: unknown }).stop_reason;
  return typeof stopReason === "string" ? stopReason : undefined;
}

type RunErrorMetadata = Pick<
  LocalProviderErrorInfo,
  "message" | "detail" | "error_type" | "retryable"
> & { run_id?: string };

function runErrorInfo(
  chunk: LettaStreamingResponse,
): RunErrorMetadata | undefined {
  if (chunk.message_type !== "error_message") return undefined;
  const record = chunk as {
    message?: unknown;
    detail?: unknown;
    error_type?: unknown;
    retryable?: unknown;
  };
  const message = typeof record.message === "string" ? record.message : "";
  const detail =
    typeof record.detail === "string"
      ? record.detail
      : message || "Unknown local backend error";
  const errorType =
    record.error_type === "llm_error" ||
    record.error_type === "local_backend_error"
      ? record.error_type
      : "local_backend_error";
  return {
    message: message || detail,
    detail,
    error_type: errorType,
    retryable: record.retryable === true,
  };
}

function attachRunId(
  chunk: LettaStreamingResponse,
  runId: string,
): LettaStreamingResponse {
  (chunk as { run_id?: string }).run_id = runId;
  return chunk;
}

function chunkSeqId(chunk: LettaStreamingResponse): number | undefined {
  const seqId = (chunk as { seq_id?: unknown }).seq_id;
  return typeof seqId === "number" ? seqId : undefined;
}

function cloneStreamingChunk(
  chunk: LettaStreamingResponse,
): LettaStreamingResponse {
  return JSON.parse(JSON.stringify(chunk)) as LettaStreamingResponse;
}

function localStreamProtocolError(message: string): RunErrorMetadata {
  return {
    message,
    detail: message,
    error_type: "local_backend_error",
    retryable: false,
  };
}

function localErrorChunk(info: RunErrorMetadata): LettaStreamingResponse {
  return {
    message_type: "error_message",
    message: info.message,
    detail: info.detail,
    error_type: info.error_type,
    retryable: info.retryable,
  } as unknown as LettaStreamingResponse;
}

function localStopReasonChunk(stopReason: string): LettaStreamingResponse {
  return {
    message_type: "stop_reason",
    stop_reason: stopReason,
  } as LettaStreamingResponse;
}

function effectiveAgentForConversation(
  agent: LocalAgentRecord,
  conversation: Conversation,
): LocalAgentRecord {
  const conversationRecord = conversation as unknown as Record<string, unknown>;
  const conversationModelSettings = isRecord(conversationRecord.model_settings)
    ? conversationRecord.model_settings
    : undefined;
  return {
    ...agent,
    ...(typeof conversationRecord.model === "string"
      ? { model: conversationRecord.model }
      : {}),
    model_settings: {
      ...agent.model_settings,
      ...(conversationModelSettings ?? {}),
      ...(typeof conversationRecord.context_window_limit === "number"
        ? { context_window_limit: conversationRecord.context_window_limit }
        : {}),
    },
  };
}

function createReplayStream(
  chunks: LettaStreamingResponse[],
): Stream<LettaStreamingResponse> {
  const controller = new AbortController();
  return {
    controller,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield cloneStreamingChunk(chunk);
      }
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function isTerminalRun(run: Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "cancelled"
  );
}

export interface HeadlessBackendOptions {
  modelHandle?: string;
  runIdPrefix?: string;
  runMetadataBackend?: string;
}

const COMPLETED_REPLAY_LIMIT = 32;
const COMPLETED_RUN_LIMIT = 1024;

const FAKE_HEADLESS_MODEL = "dev/fake-headless";

export const HEADLESS_BACKEND_CAPABILITIES: BackendCapabilities = {
  remoteMemfs: false,
  serverSideToolManagement: false,
  serverSecrets: false,
  promptRecompile: false,
  byokProviderRefresh: false,
  localModelCatalog: true,
  localMemfs: false,
  environmentRouting: false,
};

export class HeadlessBackend implements Backend {
  readonly capabilities = HEADLESS_BACKEND_CAPABILITIES;

  protected readonly store: LocalStore;
  private readonly executor: HeadlessTurnExecutor;
  private readonly runs = new Map<string, Run>();
  private readonly activeRunByConversation = new Map<string, string>();
  private readonly persistingStreamsByKey = new Map<string, number>();
  private readonly runControllerByRunId = new Map<string, AbortController>();
  private readonly runStartupPreemptByRunId = new Map<string, () => void>();
  private readonly runChunksByRunId = new Map<
    string,
    LettaStreamingResponse[]
  >();
  private readonly modelHandle: string;
  private readonly runIdPrefix: string;
  private readonly runMetadataBackend: string;
  private completedRunIds: string[] = [];
  private runSeq = 0;
  private timestampSeq = 0;

  constructor(
    agentId = "agent-fake-headless",
    executor: HeadlessTurnExecutor = new DeterministicPongExecutor(),
    storeOptions: LocalStoreOptions = {},
    options: HeadlessBackendOptions = {},
  ) {
    this.modelHandle = options.modelHandle ?? FAKE_HEADLESS_MODEL;
    this.runIdPrefix = options.runIdPrefix ?? "run-fake-headless-";
    this.runMetadataBackend = options.runMetadataBackend ?? "fake-headless";
    this.store = new LocalStore(agentId, {
      defaultAgentName: "Fake Headless Agent",
      defaultAgentModel: this.modelHandle,
      conversationIdPrefix: "conv-fake-headless-",
      storedMessageIdPrefix: "msg-fake-headless-",
      localMessageIdPrefix: "provider-msg-fake-headless-",
      ...storeOptions,
      isConversationBusy: (key) =>
        this.activeRunByConversation.has(key) ||
        this.persistingStreamsByKey.has(key),
    });
    this.executor = executor;
  }

  async retrieveAgent(agentId: string): Promise<AgentState> {
    return this.store.retrieveAgent(agentId);
  }

  async listAgents(...args: Parameters<Backend["listAgents"]>) {
    const [body] = args;
    return this.store.listAgents(body) as never;
  }

  async deleteConversation(conversationId: string) {
    const runs = [...this.runs.values()].filter(
      (run) => run.conversation_id === conversationId,
    );
    if (
      this.persistingStreamsByKey.has(
        localConversationKey(
          conversationId,
          this.store.resolveAgentIdForConversation(conversationId),
        ),
      ) ||
      runs.some((run) => !isTerminalRun(run))
    ) {
      throw new ConversationBusyError(
        "Conversation has an active run or response stream",
      );
    }
    this.store.deleteConversation(conversationId);
    for (const run of runs) {
      this.activeRunByConversation.delete(
        localConversationKey(conversationId, run.agent_id),
      );
      this.runs.delete(run.id);
      this.runChunksByRunId.delete(run.id);
      this.runControllerByRunId.delete(run.id);
      this.runStartupPreemptByRunId.delete(run.id);
    }
    this.completedRunIds = this.completedRunIds.filter((id) =>
      this.runs.has(id),
    );
  }

  async deleteAgent(...args: Parameters<Backend["deleteAgent"]>) {
    const [agentId] = args;
    this.store.deleteAgent(agentId);
    return undefined as never;
  }

  async updateAgent(...args: Parameters<Backend["updateAgent"]>) {
    const [agentId, body] = args;
    return this.store.updateAgent(agentId, body);
  }

  createAgent(...args: Parameters<Backend["createAgent"]>) {
    const [body] = args;
    return Promise.resolve(this.store.createAgent(body));
  }

  async retrieveConversation(conversationId: string): Promise<Conversation> {
    return this.store.retrievePublicConversation(conversationId);
  }

  hasLocalConversation(conversationId: string): boolean {
    return !!this.store.findConversation(conversationId);
  }

  listAllLocalConversations(agentId?: string): Conversation[] {
    return this.store.listConversations({
      agent_id: agentId,
      limit: Number.MAX_SAFE_INTEGER,
    });
  }

  async listConversations(...args: Parameters<Backend["listConversations"]>) {
    const [body] = args;
    return this.store.listConversations(body) as never;
  }

  async createConversation(
    body: ConversationCreateBody,
  ): Promise<Conversation> {
    return this.store.createConversation(body);
  }

  updateConversation(...args: Parameters<Backend["updateConversation"]>) {
    const [conversationId, body] = args;
    return Promise.resolve(this.store.updateConversation(conversationId, body));
  }

  async recompileConversation(
    ..._args: Parameters<Backend["recompileConversation"]>
  ): ReturnType<Backend["recompileConversation"]> {
    throw new Error("Prompt recompile is not supported by this backend yet");
  }

  async listConversationMessages(
    ...args: Parameters<Backend["listConversationMessages"]>
  ): ReturnType<Backend["listConversationMessages"]> {
    const [conversationId, body] = args;
    return createPage(
      this.store.listConversationMessages(conversationId, body),
    ) as never;
  }

  async compactConversationMessages(
    ..._args: Parameters<Backend["compactConversationMessages"]>
  ): ReturnType<Backend["compactConversationMessages"]> {
    throw new Error("Compaction is not supported by this backend yet");
  }

  async listAgentMessages(
    ...args: Parameters<Backend["listAgentMessages"]>
  ): ReturnType<Backend["listAgentMessages"]> {
    const [agentId, body] = args;
    return createPage(this.store.listAgentMessages(agentId, body)) as never;
  }

  async retrieveMessage(
    ...args: Parameters<Backend["retrieveMessage"]>
  ): ReturnType<Backend["retrieveMessage"]> {
    const [messageId] = args;
    return this.store.retrieveMessage(messageId) as never;
  }

  async getConversationResumeTail(
    agentId: string,
    conversationId: string,
    options: ConversationResumeTailOptions,
  ): Promise<ConversationResumeTail> {
    const body = {
      limit: options.limit,
      order: "desc",
      include_return_message_types: options.includeReturnMessageTypes,
    } as ConversationMessageListBody;

    if (conversationId && conversationId !== "default") {
      const conversation = this.store.retrieveConversation(
        conversationId,
        agentId,
      );
      return {
        conversation,
        messages: this.store.listConversationMessages(conversation.id, {
          ...body,
          agent_id: agentId,
        } as ConversationMessageListBody) as never,
      };
    }

    return {
      messages: this.store.listAgentMessages(agentId, {
        ...body,
        conversation_id: "default",
      } as never) as never,
    };
  }

  async listModels(): ReturnType<Backend["listModels"]> {
    const llmConfigPatch = mapModelHandleToLlmConfigPatch(this.modelHandle);
    return [
      {
        handle: this.modelHandle,
        model: llmConfigPatch.model ?? this.modelHandle,
        model_endpoint_type: llmConfigPatch.model_endpoint_type ?? "openai",
      },
    ] as never;
  }

  async createConversationMessageStream(
    conversationId: string,
    body: ConversationMessageCreateBody,
    options?: { signal?: AbortSignal },
  ) {
    return this.executeConversationTurn(conversationId, body, options);
  }

  async streamConversationMessages(
    conversationId: string,
    body: ConversationMessageStreamBody,
    options?: { signal?: AbortSignal },
  ) {
    return this.executeConversationTurn(conversationId, body, options);
  }

  async cancelConversation(...args: Parameters<Backend["cancelConversation"]>) {
    const [conversationIdOrAgentId] = args;
    const runId =
      this.activeRunByConversation.get(
        localConversationKey(
          conversationIdOrAgentId,
          this.store.resolveAgentIdForConversation(conversationIdOrAgentId),
        ),
      ) ??
      this.activeRunByConversation.get(
        localConversationKey("default", conversationIdOrAgentId),
      ) ??
      this.findActiveRunByAgentId(conversationIdOrAgentId);
    const run = runId ? this.runs.get(runId) : undefined;
    if (run?.conversation_id && run.agent_id) {
      this.store.settleInterruptedToolCalls(run.conversation_id, {
        agentId: run.agent_id,
      });
    } else {
      this.store.settleInterruptedToolCalls(conversationIdOrAgentId);
    }
    if (runId) {
      const controller = this.runControllerByRunId.get(runId);
      const preemptStartup = this.runStartupPreemptByRunId.get(runId);
      this.recordRunChunk(runId, {
        message_type: "stop_reason",
        stop_reason: "cancelled",
      } as LettaStreamingResponse);
      this.completeRun(runId, "cancelled");
      controller?.abort();
      preemptStartup?.();
    }
    return { status: "cancelled" } as never;
  }

  async cancelRun(...args: Parameters<Backend["cancelRun"]>) {
    const [agentId, runId] = args;
    const run = this.runs.get(runId);
    if (!run || run.agent_id !== agentId || isTerminalRun(run)) {
      return { [runId]: "failed" } as never;
    }

    return this.cancelRunById(runId);
  }

  private async cancelRunById(runId: string) {
    const run = this.runs.get(runId);
    if (!run || isTerminalRun(run)) {
      return { [runId]: "failed" } as never;
    }

    if (run.conversation_id) {
      this.store.settleInterruptedToolCalls(run.conversation_id, {
        agentId: run.agent_id,
      });
    } else {
      this.store.settleInterruptedToolCalls(run.agent_id);
    }
    const controller = this.runControllerByRunId.get(runId);
    const preemptStartup = this.runStartupPreemptByRunId.get(runId);
    this.recordRunChunk(runId, {
      message_type: "stop_reason",
      stop_reason: "cancelled",
    } as LettaStreamingResponse);
    this.completeRun(runId, "cancelled");
    controller?.abort();
    preemptStartup?.();
    return { [runId]: "cancelled" } as never;
  }

  async cancelConversationRun(
    ...args: Parameters<Backend["cancelConversationRun"]>
  ) {
    const [conversationId, requestedRunId] = args;
    const runId =
      requestedRunId ??
      this.activeRunByConversation.get(
        localConversationKey(
          conversationId,
          this.store.resolveAgentIdForConversation(conversationId),
        ),
      );
    if (!runId) return {} as never;
    const run = this.runs.get(runId);
    if (!run || run.conversation_id !== conversationId || isTerminalRun(run)) {
      return { [runId]: "failed" } as never;
    }
    return this.cancelRunById(runId);
  }

  async latestConversationRun(conversationId: string): Promise<Run | null> {
    let latest: Run | null = null;
    for (const run of this.runs.values()) {
      if (run.conversation_id === conversationId) latest = run;
    }
    return latest;
  }

  async retrieveRun(runId: string) {
    const run = this.runs.get(runId);
    if (!run) throw new LocalBackendNotFoundError("Run", runId);
    return run as never;
  }

  async streamRunMessages(runId: string, body: RunMessageStreamBody) {
    if (!this.runs.has(runId)) {
      throw new LocalBackendNotFoundError("Run", runId);
    }
    const startingAfter =
      typeof body?.starting_after === "number"
        ? body.starting_after
        : undefined;
    const chunks = (this.runChunksByRunId.get(runId) ?? []).filter((chunk) => {
      if (startingAfter === undefined) return true;
      return (chunkSeqId(chunk) ?? 0) > startingAfter;
    });
    return createReplayStream(chunks) as never;
  }

  async forkConversation(...args: Parameters<Backend["forkConversation"]>) {
    const [conversationId, options] = args;
    return this.store.forkConversation(conversationId, options);
  }

  private async executeConversationTurn(
    conversationId: string,
    body: ConversationMessageCreateBody | ConversationMessageStreamBody,
    options?: { signal?: AbortSignal },
  ) {
    if (options?.signal?.aborted) {
      throw new APIUserAbortError();
    }
    const turnAgentId =
      (body as { agent_id?: string }).agent_id ??
      this.store.resolveAgentIdForConversation(conversationId);
    const activeRunId = this.activeRunByConversation.get(
      localConversationKey(conversationId, turnAgentId),
    );
    const activeRun = activeRunId ? this.runs.get(activeRunId) : undefined;
    if (activeRun && !isTerminalRun(activeRun)) {
      throw new Error(
        `Conversation ${conversationId} already has an active run (${activeRun.id})`,
      );
    }
    const messages = (body as { messages?: unknown[] }).messages ?? [];
    const isApprovalTurn = messages.some(
      (m) => (m as { type?: string }).type === "approval",
    );
    if (!isApprovalTurn) {
      this.store.settleInterruptedToolCalls(conversationId, {
        reason: TURN_DID_NOT_COMPLETE,
      });
    }

    const turnInput = this.store.appendTurnInput(conversationId, body);
    const run = this.startRun(
      turnInput.conversationId,
      turnInput.agentId,
      body,
    );
    let preemptStartup!: () => void;
    const startupPreempted = new Promise<never>((_, reject) => {
      preemptStartup = () => reject(new APIUserAbortError());
    });
    startupPreempted.catch(() => {});
    this.runStartupPreemptByRunId.set(run.id, preemptStartup);
    const preemptOnSignal = () => preemptStartup();
    options?.signal?.addEventListener("abort", preemptOnSignal, {
      once: true,
    });
    const history = this.store.listConversationMessages(
      turnInput.conversationId,
      {
        agent_id: turnInput.agentId,
        order: "asc",
      } as ConversationMessageListBody,
    );
    const uiMessages = this.store.listLocalMessages(
      turnInput.conversationId,
      turnInput.agentId,
    );
    const agent = effectiveAgentForConversation(
      this.store.retrieveExecutionAgentRecord(
        turnInput.conversationId,
        turnInput.agentId,
      ),
      this.store.retrieveConversation(
        turnInput.conversationId,
        turnInput.agentId,
      ),
    );
    let resolvedPrompt:
      | string
      | {
          systemPrompt: string;
          midConversationSystemPrompt?: string;
        };
    try {
      const promptPromise = Promise.resolve().then(() =>
        this.resolveSystemPromptForTurn({
          conversationId: turnInput.conversationId,
          agentId: turnInput.agentId,
          agent,
          body,
          history,
          uiMessages,
        }),
      );
      try {
        resolvedPrompt = await Promise.race([promptPromise, startupPreempted]);
      } catch (error) {
        promptPromise.catch(() => {});
        if (this.turnWasAborted(run.id, options?.signal)) {
          this.cancelUnobservedRun(run.id);
          throw new APIUserAbortError();
        }
        this.failRun(run.id, error);
        throw error;
      }
      const systemPrompt =
        typeof resolvedPrompt === "string"
          ? resolvedPrompt
          : resolvedPrompt.systemPrompt;
      const midConversationSystemPrompt =
        typeof resolvedPrompt === "string"
          ? undefined
          : resolvedPrompt.midConversationSystemPrompt;
      if (this.turnWasAborted(run.id, options?.signal)) {
        this.cancelUnobservedRun(run.id);
        throw new APIUserAbortError();
      }
      let stream: Stream<LettaStreamingResponse>;
      const executePromise = Promise.resolve().then(() =>
        this.executor.execute({
          conversationId: turnInput.conversationId,
          agentId: turnInput.agentId,
          agent,
          systemPrompt,
          midConversationSystemPrompt,
          body,
          history,
          uiMessages,
        }),
      );
      try {
        stream = await Promise.race([executePromise, startupPreempted]);
      } catch (error) {
        if (this.turnWasAborted(run.id, options?.signal)) {
          void executePromise.then(
            (late) => late.controller.abort(),
            () => {},
          );
          this.cancelUnobservedRun(run.id);
          throw new APIUserAbortError();
        }
        this.failRun(run.id, error);
        throw error;
      }
      if (this.turnWasAborted(run.id, options?.signal)) {
        stream.controller.abort();
        this.cancelUnobservedRun(run.id);
        throw new APIUserAbortError();
      }
      this.runControllerByRunId.set(run.id, stream.controller);
      return this.persistExecutorStream(
        turnInput.conversationId,
        turnInput.agentId,
        stream,
        run.id,
      );
    } finally {
      this.runStartupPreemptByRunId.delete(run.id);
      options?.signal?.removeEventListener("abort", preemptOnSignal);
    }
  }

  protected async resolveSystemPromptForTurn(input: {
    conversationId: string;
    agentId: string;
    agent: ReturnType<LocalStore["retrieveAgentRecord"]>;
    body: ConversationMessageCreateBody | ConversationMessageStreamBody;
    history: ReturnType<LocalStore["listConversationMessages"]>;
    uiMessages: ReturnType<LocalStore["listLocalMessages"]>;
  }): Promise<
    string | { systemPrompt: string; midConversationSystemPrompt?: string }
  > {
    return input.agent.system;
  }

  private startRun(
    conversationId: string,
    agentId: string,
    body: ConversationMessageCreateBody | ConversationMessageStreamBody,
  ): Run {
    this.runSeq += 1;
    const createdAt = timestampForRun(++this.timestampSeq);
    const run = {
      id: `${this.runIdPrefix}${this.runSeq}`,
      agent_id: agentId,
      conversation_id: conversationId,
      status: "running",
      created_at: createdAt,
      background:
        typeof (body as { background?: unknown }).background === "boolean"
          ? (body as { background: boolean }).background
          : null,
      metadata: {
        backend: this.runMetadataBackend,
      },
    } as Run;
    this.runs.set(run.id, run);
    this.runChunksByRunId.set(run.id, []);
    this.activeRunByConversation.set(
      localConversationKey(conversationId, agentId),
      run.id,
    );
    return run;
  }

  private completeRun(
    runId: string,
    stopReason: string,
    errorInfo?: RunErrorMetadata,
  ): void {
    const run = this.runs.get(runId);
    if (!run) return;
    if (isTerminalRun(run)) return;
    const completedAt = timestampForRun(++this.timestampSeq);
    const status =
      stopReason === "error" || stopReason === "llm_api_error"
        ? "failed"
        : stopReason === "cancelled"
          ? "cancelled"
          : "completed";
    this.runs.set(runId, {
      ...run,
      status,
      stop_reason: stopReason as Run["stop_reason"],
      completed_at: completedAt,
      metadata:
        status === "failed" && errorInfo
          ? {
              ...(run.metadata ?? {}),
              error: {
                ...errorInfo,
                run_id: runId,
              },
            }
          : run.metadata,
    });
    this.releaseActiveRun(run);
    this.runControllerByRunId.delete(runId);
    this.runStartupPreemptByRunId.delete(runId);
  }

  private failRun(runId: string, error: unknown): void {
    const run = this.runs.get(runId);
    if (!run) return;
    if (isTerminalRun(run)) return;
    const info = normalizeLocalProviderError(error);
    this.runs.set(runId, {
      ...run,
      status: "failed",
      stop_reason: info.stop_reason as Run["stop_reason"],
      completed_at: timestampForRun(++this.timestampSeq),
      metadata: {
        ...(run.metadata ?? {}),
        error: {
          message: info.message,
          detail: info.detail,
          error_type: info.error_type,
          retryable: info.retryable,
          run_id: runId,
        },
      },
    });
    this.releaseActiveRun(run);
    this.runControllerByRunId.delete(runId);
    this.runStartupPreemptByRunId.delete(runId);
  }

  private cancelUnobservedRun(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || isTerminalRun(run)) return;
    this.recordRunChunk(runId, {
      message_type: "stop_reason",
      stop_reason: "cancelled",
    } as LettaStreamingResponse);
    this.completeRun(runId, "cancelled");
  }

  private turnWasAborted(runId: string, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    const run = this.runs.get(runId);
    return !run || isTerminalRun(run);
  }

  private releaseActiveRun(run: Run): void {
    this.completedRunIds.push(run.id);
    const expiredReplay = this.completedRunIds.at(-1 - COMPLETED_REPLAY_LIMIT);
    if (expiredReplay) this.runChunksByRunId.delete(expiredReplay);
    if (this.completedRunIds.length > COMPLETED_RUN_LIMIT) {
      const oldest = this.completedRunIds.shift();
      if (oldest) this.runs.delete(oldest);
    }
    if (!run.conversation_id) return;
    const key = localConversationKey(run.conversation_id, run.agent_id);
    if (this.activeRunByConversation.get(key) === run.id) {
      this.activeRunByConversation.delete(key);
    }
  }

  private findActiveRunByAgentId(agentId: string): string | undefined {
    for (const [runId, run] of this.runs.entries()) {
      if (run.agent_id === agentId && !isTerminalRun(run)) return runId;
    }
    return undefined;
  }

  private recordRunChunk(
    runId: string,
    chunk: LettaStreamingResponse,
  ): LettaStreamingResponse {
    const chunks = this.runChunksByRunId.get(runId) ?? [];
    const recorded = attachRunId(cloneStreamingChunk(chunk), runId);
    if (chunkSeqId(recorded) === undefined) {
      (recorded as { seq_id?: number }).seq_id = chunks.length + 1;
    }
    chunks.push(recorded);
    return recorded;
  }

  private persistExecutorStream(
    conversationId: string,
    agentId: string,
    stream: Stream<LettaStreamingResponse>,
    runId: string,
  ): Stream<LettaStreamingResponse> {
    const store = this.store;
    const backend = this;
    return {
      controller: stream.controller,
      async *[Symbol.asyncIterator]() {
        if (!backend.runs.has(runId))
          throw new LocalBackendNotFoundError("Run", runId);
        const key = localConversationKey(conversationId, agentId);
        const streams = backend.persistingStreamsByKey;
        streams.set(key, (streams.get(key) ?? 0) + 1);
        let sawStopReason = false;
        let sawApprovalRequest = false;
        let pendingErrorInfo: RunErrorMetadata | undefined;
        try {
          for await (const rawChunk of stream) {
            const chunk = attachRunId(rawChunk, runId);
            if (chunk.message_type === "approval_request_message") {
              sawApprovalRequest = true;
            }
            const errorInfo = runErrorInfo(chunk);
            if (errorInfo) {
              pendingErrorInfo = errorInfo;
            }
            const stopReason = runStopReason(chunk);
            if (stopReason) {
              sawStopReason = true;
              backend.completeRun(runId, stopReason, pendingErrorInfo);
            }

            const persisted = store.appendStreamChunk(
              conversationId,
              agentId,
              chunk,
            );
            if (!isLocalStateChunkOnly(persisted)) {
              yield backend.recordRunChunk(
                runId,
                attachRunId(persisted, runId),
              );
            }
          }
          if (!sawStopReason) {
            if (pendingErrorInfo) {
              backend.completeRun(runId, "error", pendingErrorInfo);
              yield backend.recordRunChunk(
                runId,
                attachRunId(localStopReasonChunk("error"), runId),
              );
            } else if (sawApprovalRequest) {
              backend.completeRun(runId, "requires_approval");
              yield backend.recordRunChunk(
                runId,
                attachRunId(localStopReasonChunk("requires_approval"), runId),
              );
            } else {
              const info = localStreamProtocolError(
                "Local provider stream ended without a stop reason.",
              );
              backend.completeRun(runId, "error", info);
              for (const terminalChunk of [
                localErrorChunk(info),
                localStopReasonChunk("error"),
              ]) {
                const chunk = attachRunId(terminalChunk, runId);
                const persisted = store.appendStreamChunk(
                  conversationId,
                  agentId,
                  chunk,
                );
                if (!isLocalStateChunkOnly(persisted)) {
                  yield backend.recordRunChunk(
                    runId,
                    attachRunId(persisted, runId),
                  );
                }
              }
            }
          }
        } catch (error) {
          backend.failRun(runId, error);
          throw error;
        } finally {
          const remaining = (streams.get(key) ?? 1) - 1;
          if (remaining) streams.set(key, remaining);
          else streams.delete(key);
        }
      },
    } as unknown as Stream<LettaStreamingResponse>;
  }
}

export { HeadlessBackend as FakeHeadlessBackend };
