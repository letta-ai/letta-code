import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Letta } from "@letta-ai/letta-client";
import {
  APIConnectionError,
  NotFoundError,
} from "@letta-ai/letta-client/core/error";
import type {
  Message,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { Conversation } from "@letta-ai/letta-client/resources/conversations/conversations";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import {
  type ChatGPTUsageSnapshot,
  normalizeCloudChatGPTUsageResponse,
} from "@/providers/chatgpt-usage-service";
import type { getClient } from "./api/client";
import type {
  ConversationForkContextOptions,
  ForkConversationOptions,
  forkConversation as forkConversationRequest,
} from "./api/conversations";
import {
  type CloudReflectionConfig,
  retrieveCloudReflectionConfig,
} from "./api/reflection";
import {
  postReflectionRun,
  REFLECTION_UNSUPPORTED,
  type ReflectionRunReceipt,
  type ReflectionRunRequest,
} from "./api/reflection-runs";
import { isCloudServerUrl } from "./api/server-url";
import { withStreamHeadersTimeout } from "./api/stream-headers-timeout";
import { conversationCostModel, withClientUsageCost } from "./api/usage-cost";
import {
  type BackendMode,
  resolveBackendMode,
  setConfiguredBackendMode,
} from "./backend-mode";
import {
  notifyConversationCompacted,
  tapConversationCompaction,
} from "./compaction-events";
import { LocalBackend } from "./local/local-backend";
import {
  getLocalBackendStorageDir as getLocalBackendStorageDirFromPaths,
  LOCAL_BACKEND_EXPERIMENTAL_ENV,
} from "./local/paths";

export type { BackendMode };
export { isExperimentalLocalBackendEnabled } from "./backend-mode";

export type APIClient = Awaited<ReturnType<typeof getClient>>;
type GetAPIClient = typeof getClient;
type ForkConversation = typeof forkConversationRequest;

export type ConversationMessageCreateParams = Parameters<
  APIClient["conversations"]["messages"]["create"]
>;
export type ConversationMessageCreateBody = ConversationMessageCreateParams[1];
export type ConversationMessageCreateOptions =
  ConversationMessageCreateParams[2];

export type ConversationMessageStreamParams = Parameters<
  APIClient["conversations"]["messages"]["stream"]
>;
export type ConversationMessageStreamBody = ConversationMessageStreamParams[1];
export type ConversationMessageStreamOptions =
  ConversationMessageStreamParams[2];

export type RunMessageStreamParams = Parameters<
  APIClient["runs"]["messages"]["stream"]
>;
export type RunMessageStreamBody = RunMessageStreamParams[1];
export type RunMessageStreamOptions = RunMessageStreamParams[2];

export type RunRetrieveParams = Parameters<APIClient["runs"]["retrieve"]>;
export type RunRetrieveOptions = RunRetrieveParams[1];

export type AgentRetrieveParams = Parameters<APIClient["agents"]["retrieve"]>;
export type AgentRetrieveOptions = AgentRetrieveParams[1];

export type AgentListParams = Parameters<APIClient["agents"]["list"]>;
export type AgentListBody = AgentListParams[0];

export type AgentDeleteParams = Parameters<APIClient["agents"]["delete"]>;
export type AgentDeleteOptions = AgentDeleteParams[1];

export type AgentUpdateParams = Parameters<APIClient["agents"]["update"]>;
export type AgentUpdateBody = AgentUpdateParams[1];
export type AgentUpdateOptions = AgentUpdateParams[2];

export type AgentCreateParams = Parameters<APIClient["agents"]["create"]>;
export type AgentCreateBody = AgentCreateParams[0];
export type AgentCreateOptions = AgentCreateParams[1];

export type ConversationRetrieveParams = Parameters<
  APIClient["conversations"]["retrieve"]
>;
export type ConversationRetrieveOptions = ConversationRetrieveParams[1];

export type ConversationListParams = Parameters<
  APIClient["conversations"]["list"]
>;
export type ConversationListBody = ConversationListParams[0];

export type ConversationCreateParams = Parameters<
  APIClient["conversations"]["create"]
>;
export type ConversationCreateBody = ConversationCreateParams[0] & {
  context_window_limit?: number | null;
};
export type ConversationCreateOptions = ConversationCreateParams[1];

export type ConversationUpdateParams = Parameters<
  APIClient["conversations"]["update"]
>;
export type ConversationUpdateBody = ConversationUpdateParams[1];
export type ConversationUpdateOptions = ConversationUpdateParams[2];

export type ConversationRecompileParams = Parameters<
  APIClient["conversations"]["recompile"]
>;
export type ConversationRecompileBody = ConversationRecompileParams[1];
export type ConversationRecompileOptions = ConversationRecompileParams[2];

export type ConversationMessageListParams = Parameters<
  APIClient["conversations"]["messages"]["list"]
>;
export type ConversationMessageListBody = ConversationMessageListParams[1];
export type ConversationMessageListOptions = ConversationMessageListParams[2];
export const DEFAULT_CONVERSATION_MESSAGE_ORDER = "desc";

function toApiConversationMessageListBody(
  body?: ConversationMessageListBody,
): ConversationMessageListBody | undefined {
  const order = body?.order ?? DEFAULT_CONVERSATION_MESSAGE_ORDER;
  if (!body || order !== "desc" || (!body.before && !body.after)) {
    return body;
  }

  return {
    ...body,
    before: body.after,
    after: body.before,
  };
}

export type ConversationMessageCompactParams = Parameters<
  APIClient["conversations"]["messages"]["compact"]
>;
export type ConversationMessageCompactBody =
  ConversationMessageCompactParams[1];
export type ConversationMessageCompactOptions =
  ConversationMessageCompactParams[2];

export type AgentMessageListParams = Parameters<
  APIClient["agents"]["messages"]["list"]
>;
export type AgentMessageListBody = AgentMessageListParams[1];
export type AgentMessageListOptions = AgentMessageListParams[2];

export type MessageRetrieveParams = Parameters<
  APIClient["messages"]["retrieve"]
>;
export type MessageRetrieveOptions = MessageRetrieveParams[1];

export type ModelsListParams = Parameters<APIClient["models"]["list"]>;
export type ModelsListOptions = ModelsListParams[0];

export interface ConversationResumeTailOptions {
  limit: number;
  includeReturnMessageTypes?: string[];
}

export interface ConversationResumeTail {
  conversation?: Awaited<ReturnType<APIClient["conversations"]["retrieve"]>>;
  messages: Message[];
}

export interface BackendCapabilities {
  remoteMemfs: boolean;
  serverSideToolManagement: boolean;
  serverSecrets: boolean;
  promptRecompile: boolean;
  byokProviderRefresh: boolean;
  localModelCatalog: boolean;
  localMemfs: boolean;
  environmentRouting: boolean;
  streamResume: boolean;
}

export interface AgentSecret {
  key: string;
  value: string;
}

export interface AgentSecretsRequestOptions {
  timeoutMs?: number;
  maxRetries?: number;
}

export interface Backend {
  readonly capabilities: BackendCapabilities;

  retrieveAgent(
    agentId: string,
    options?: AgentRetrieveOptions,
    requestOptions?: AgentRetrieveParams[2],
  ): Promise<Awaited<ReturnType<APIClient["agents"]["retrieve"]>>>;

  listAgents(
    body?: AgentListBody,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["list"]>>>;

  deleteAgent(
    agentId: string,
    options?: AgentDeleteOptions,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["delete"]>>>;

  updateAgent(
    agentId: string,
    body: AgentUpdateBody,
    options?: AgentUpdateOptions,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["update"]>>>;

  retrieveReflectionConfig?(
    agentId: string,
    options?: { headers: Record<string, string> },
  ): Promise<CloudReflectionConfig | null>;

  enqueueReflectionRun?(
    agentId: string,
    request: ReflectionRunRequest,
    options?: { headers: Record<string, string> },
  ): Promise<ReflectionRunReceipt>;

  listAgentSecrets?(
    agentId: string,
    options?: AgentSecretsRequestOptions,
  ): Promise<AgentSecret[]>;
  mutateAgentVaultSecret?(
    agentId: string,
    key: string,
    value?: string,
  ): Promise<boolean>;

  createAgent(
    body: AgentCreateBody,
    options?: AgentCreateOptions,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["create"]>>>;

  retrieveConversation(
    conversationId: string,
    options?: ConversationRetrieveOptions,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["retrieve"]>>>;

  listAllLocalConversations?(agentId?: string): Conversation[];

  listConversations(
    body?: ConversationListBody,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["list"]>>>;

  createConversation(
    body: ConversationCreateBody,
    options?: ConversationCreateOptions,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["create"]>>>;

  createEphemeralConversation?(body: {
    model: string;
    system: string;
    model_settings?: Record<string, unknown>;
    context_window_limit?: number | null;
    parent_agent_id?: string | null;
    name?: string;
    is_subagent?: boolean;
  }): Promise<Awaited<ReturnType<APIClient["conversations"]["create"]>>>;

  deleteConversation?(
    conversationId: string,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["delete"]>>>;

  updateConversation(
    conversationId: string,
    body: ConversationUpdateBody,
    options?: ConversationUpdateOptions,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["update"]>>>;

  recompileConversation(
    conversationId: string,
    body?: ConversationRecompileBody,
    options?: ConversationRecompileOptions,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["recompile"]>>>;

  listConversationMessages(
    conversationId: string,
    body?: ConversationMessageListBody,
    options?: ConversationMessageListOptions,
  ): Promise<
    Awaited<ReturnType<APIClient["conversations"]["messages"]["list"]>>
  >;

  compactConversationMessages(
    conversationId: string,
    body?: ConversationMessageCompactBody,
    options?: ConversationMessageCompactOptions,
  ): Promise<
    Awaited<ReturnType<APIClient["conversations"]["messages"]["compact"]>>
  >;

  listAgentMessages(
    agentId: string,
    body?: AgentMessageListBody,
    options?: AgentMessageListOptions,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["messages"]["list"]>>>;

  retrieveMessage(
    messageId: string,
    options?: MessageRetrieveOptions,
  ): Promise<Awaited<ReturnType<APIClient["messages"]["retrieve"]>>>;

  getConversationResumeTail(
    agentId: string,
    conversationId: string,
    options: ConversationResumeTailOptions,
  ): Promise<ConversationResumeTail>;

  listModels(
    options?: ModelsListOptions,
  ): Promise<Awaited<ReturnType<APIClient["models"]["list"]>>>;

  readChatGPTUsage?(
    providerName: string,
    signal?: AbortSignal,
  ): Promise<ChatGPTUsageSnapshot | null>;

  createConversationMessageStream(
    conversationId: string,
    body: ConversationMessageCreateBody,
    options?: ConversationMessageCreateOptions,
  ): Promise<
    Awaited<ReturnType<APIClient["conversations"]["messages"]["create"]>>
  >;

  streamConversationMessages(
    conversationId: string,
    body: ConversationMessageStreamBody,
    options?: ConversationMessageStreamOptions,
  ): Promise<
    Awaited<ReturnType<APIClient["conversations"]["messages"]["stream"]>>
  >;

  cancelConversation(
    conversationIdOrAgentId: string,
  ): Promise<Awaited<ReturnType<APIClient["conversations"]["cancel"]>>>;

  cancelRun(
    agentId: string,
    runId: string,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["messages"]["cancel"]>>>;

  cancelConversationRun(
    conversationId: string,
    runId?: string | null,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["messages"]["cancel"]>>>;

  latestConversationRun(conversationId: string): Promise<Run | null>;

  retrieveRun(
    runId: string,
    options?: RunRetrieveOptions,
  ): Promise<Awaited<ReturnType<APIClient["runs"]["retrieve"]>>>;

  streamRunMessages(
    runId: string,
    body: RunMessageStreamBody,
    options?: RunMessageStreamOptions,
  ): Promise<Awaited<ReturnType<APIClient["runs"]["messages"]["stream"]>>>;

  getConversationForkContext(
    conversationId: string,
    options: ConversationForkContextOptions,
  ): Promise<string | null>;

  forkConversation(
    conversationId: string,
    options?: ForkConversationOptions,
  ): ReturnType<typeof forkConversationRequest>;

  getLocalStorageDir?(): string | undefined;
}

interface APIBackendDeps {
  getClient?: GetAPIClient;
  forkConversation?: ForkConversation;
}

function withMetadataTimeout(
  client: APIClient,
  options?: Letta.RequestOptions,
) {
  const override = Number(
    process.env.LETTA_METADATA_TIMEOUT_MS?.trim() || undefined,
  );
  if (override === 0) return options;
  const limit =
    Number.isSafeInteger(override) && override > 0 ? override : 10_000;
  const timeout = options?.timeout ?? client.timeout;
  return {
    ...options,
    timeout: timeout > 0 ? Math.min(timeout, limit) : limit,
    maxRetries: options?.maxRetries ?? 1,
  };
}

export class APIBackend implements Backend {
  get capabilities(): BackendCapabilities {
    return {
      streamResume: true,
      remoteMemfs: true,
      serverSideToolManagement: true,
      serverSecrets: true,
      promptRecompile: true,
      byokProviderRefresh: true,
      localModelCatalog: false,
      localMemfs: false,
      environmentRouting: isCloudServerUrl() || isManagedCloudRuntime(),
    };
  }

  private readonly getApiClientOverride?: GetAPIClient;
  private readonly forkConversationOverride?: ForkConversation;
  private readonly retrieveAgentInflightByKey = new Map<
    string,
    Promise<Awaited<ReturnType<APIClient["agents"]["retrieve"]>>>
  >();

  constructor(deps: APIBackendDeps = {}) {
    this.getApiClientOverride = deps.getClient;
    this.forkConversationOverride = deps.forkConversation;
  }

  private async getClient(): Promise<APIClient> {
    if (this.getApiClientOverride) {
      return this.getApiClientOverride();
    }
    const { getClient: resolveClient } = await import("@/backend/api/client");
    return resolveClient();
  }

  async retrieveAgent(
    agentId: string,
    options?: AgentRetrieveOptions,
    requestOptions?: AgentRetrieveParams[2],
  ) {
    const client = await this.getClient();
    const retrieve = () =>
      client.agents.retrieve(
        agentId,
        options,
        withMetadataTimeout(client, requestOptions),
      );
    if (requestOptions || options !== undefined) return retrieve();

    const inflight = this.retrieveAgentInflightByKey.get(agentId);
    if (inflight) return inflight;

    const request = retrieve();
    this.retrieveAgentInflightByKey.set(agentId, request);
    try {
      return await request;
    } finally {
      this.retrieveAgentInflightByKey.delete(agentId);
    }
  }

  async retrieveReflectionConfig(
    agentId: string,
    options?: { headers: Record<string, string> },
  ): Promise<CloudReflectionConfig | null> {
    if (!isCloudServerUrl()) return null;
    const headers = options ? { ...options.headers } : undefined;
    const client = await this.getClient();
    const config = await retrieveCloudReflectionConfig(
      agentId,
      (_method, path) => client.get(path, { headers, maxRetries: 0 }),
    );
    if (!config || typeof config.cutover !== "boolean") {
      throw new Error(
        "Unable to determine reflection ownership: missing cutover configuration.",
      );
    }
    return config;
  }

  async enqueueReflectionRun(
    agentId: string,
    request: ReflectionRunRequest,
    options?: { headers: Record<string, string> },
  ): Promise<ReflectionRunReceipt> {
    if (!isCloudServerUrl()) throw new Error(REFLECTION_UNSUPPORTED);
    const body = { ...request };
    const headers = options ? { headers: { ...options.headers } } : undefined;
    const client = await this.getClient();
    return postReflectionRun(client, agentId, body, headers);
  }

  async listAgentSecrets(
    agentId: string,
    options?: AgentSecretsRequestOptions,
  ): Promise<AgentSecret[]> {
    const client = await this.getClient();
    const path = `/v1/agents/${encodeURIComponent(agentId)}/secrets`;
    if (!options) return client.get<AgentSecret[]>(path);
    return client.get<AgentSecret[]>(path, {
      ...(options.timeoutMs === undefined
        ? {}
        : { timeout: options.timeoutMs }),
      maxRetries: options.maxRetries,
    });
  }

  async mutateAgentVaultSecret(
    agentId: string,
    key: string,
    value?: string,
  ): Promise<boolean> {
    const client = await this.getClient();
    const path = `/v1/agents/${encodeURIComponent(agentId)}/vault/${encodeURIComponent(key)}`;
    if (value !== undefined) {
      await client.put(path, { body: { value } });
      return true;
    }

    try {
      await client.delete(path);
      return true;
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
  }

  async listAgents(body?: AgentListBody) {
    const client = await this.getClient();
    return client.agents.list(body);
  }

  async deleteAgent(agentId: string, options?: AgentDeleteOptions) {
    const client = await this.getClient();
    return client.agents.delete(agentId, options);
  }

  async updateAgent(
    agentId: string,
    body: AgentUpdateBody,
    options?: AgentUpdateOptions,
  ) {
    const client = await this.getClient();
    return client.agents.update(agentId, body, options);
  }

  async createAgent(body: AgentCreateBody, options?: AgentCreateOptions) {
    const client = await this.getClient();
    return client.agents.create(body, options);
  }

  async retrieveConversation(
    conversationId: string,
    options?: ConversationRetrieveOptions,
  ) {
    const client = await this.getClient();
    return client.conversations.retrieve(
      conversationId,
      withMetadataTimeout(client, options),
    );
  }

  async listConversations(body?: ConversationListBody) {
    const client = await this.getClient();
    return client.conversations.list(body);
  }

  async createConversation(
    body: ConversationCreateBody,
    options?: ConversationCreateOptions,
  ) {
    const client = await this.getClient();
    return client.conversations.create(body, options);
  }

  async deleteConversation(conversationId: string) {
    const client = await this.getClient();
    return client.conversations.delete(conversationId);
  }

  async updateConversation(
    conversationId: string,
    body: ConversationUpdateBody,
    options?: ConversationUpdateOptions,
  ) {
    const client = await this.getClient();
    return client.conversations.update(
      conversationId,
      body,
      withMetadataTimeout(client, options),
    );
  }

  async recompileConversation(
    conversationId: string,
    body?: ConversationRecompileBody,
    options?: ConversationRecompileOptions,
  ) {
    const client = await this.getClient();
    return client.conversations.recompile(conversationId, body, options);
  }

  async listConversationMessages(
    conversationId: string,
    body?: ConversationMessageListBody,
    options?: ConversationMessageListOptions,
  ) {
    const client = await this.getClient();
    return client.conversations.messages.list(
      conversationId,
      toApiConversationMessageListBody(body),
      options,
    );
  }

  async compactConversationMessages(
    conversationId: string,
    body?: ConversationMessageCompactBody,
    options?: ConversationMessageCompactOptions,
  ) {
    const client = await this.getClient();
    const result = await client.conversations.messages.compact(
      conversationId,
      body,
      options,
    );
    notifyConversationCompacted({
      backend: this,
      conversationId,
      agentId: body?.agent_id,
    });
    return result;
  }

  async listAgentMessages(
    agentId: string,
    body?: AgentMessageListBody,
    options?: AgentMessageListOptions,
  ) {
    const client = await this.getClient();
    return client.agents.messages.list(agentId, body, options);
  }

  async retrieveMessage(messageId: string, options?: MessageRetrieveOptions) {
    const client = await this.getClient();
    return client.messages.retrieve(
      messageId,
      withMetadataTimeout(client, options),
    );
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
    };

    if (conversationId && conversationId !== "default") {
      const [conversation, page] = await Promise.all([
        this.retrieveConversation(conversationId),
        this.listConversationMessages(
          conversationId,
          body as ConversationMessageListBody,
        ),
      ]);
      return { conversation, messages: page.getPaginatedItems() };
    }

    const page = await this.listAgentMessages(agentId, {
      ...body,
      conversation_id: "default",
    } as AgentMessageListBody);
    return { messages: page.getPaginatedItems() };
  }

  async listModels(options?: ModelsListOptions) {
    const client = await this.getClient();
    return client.models.list(options);
  }

  async readChatGPTUsage(providerName: string, signal?: AbortSignal) {
    const client = await this.getClient();
    const raw = await client.get<unknown>("/v1/providers/chatgpt-usage", {
      query: { provider_name: providerName },
      signal,
      timeout: 3_000,
      maxRetries: 0,
    });
    return normalizeCloudChatGPTUsageResponse({ raw, providerName });
  }

  async createConversationMessageStream(
    conversationId: string,
    body: ConversationMessageCreateBody,
    options?: ConversationMessageCreateOptions,
  ) {
    const client = await this.getClient();
    const { data: stream, response } = await client.conversations.messages
      .create(
        conversationId,
        body,
        body.streaming === false ? options : withStreamHeadersTimeout(options),
      )
      .withResponse();
    const contentType = response.headers.get("content-type") ?? "";
    if (
      contentType.split(";")[0]?.trim().toLowerCase() !== "text/event-stream"
    ) {
      stream.controller.abort();
      throw new APIConnectionError({
        message: `Connection error: expected text/event-stream, received ${contentType || "no content type"} (HTTP ${response.status}).`,
      });
    }
    withClientUsageCost(stream, () =>
      conversationCostModel(
        client,
        conversationId,
        body?.agent_id,
        body.override_model,
      ),
    );
    return stream;
  }

  async streamConversationMessages(
    conversationId: string,
    body: ConversationMessageStreamBody,
    options?: ConversationMessageStreamOptions,
  ) {
    const client = await this.getClient();
    const stream = await client.conversations.messages.stream(
      conversationId,
      body,
      options,
    );
    withClientUsageCost(stream, () =>
      conversationCostModel(client, conversationId, body?.agent_id),
    );
    return tapConversationCompaction(stream, {
      backend: this,
      conversationId,
      agentId: body?.agent_id,
    });
  }

  async cancelConversation(conversationIdOrAgentId: string) {
    const client = await this.getClient();
    return client.conversations.cancel(conversationIdOrAgentId);
  }

  async cancelRun(agentId: string, runId: string) {
    const client = await this.getClient();
    return client.agents.messages.cancel(agentId, { run_ids: [runId] });
  }

  async cancelConversationRun(
    _conversationId: string,
    _runId?: string | null,
  ): Promise<Awaited<ReturnType<APIClient["agents"]["messages"]["cancel"]>>> {
    throw new Error(
      "API backend does not support exact cancellation for conversations with agent_id:null",
    );
  }

  async latestConversationRun(conversationId: string): Promise<Run | null> {
    const client = await this.getClient();
    const runs = await client.runs.list({
      conversation_id: conversationId,
      order: "desc",
      limit: 1,
    });
    return runs.getPaginatedItems()[0] ?? null;
  }

  async retrieveRun(runId: string, options?: RunRetrieveOptions) {
    const client = await this.getClient();
    return client.runs.retrieve(runId, options);
  }

  async streamRunMessages(
    runId: string,
    body: RunMessageStreamBody,
    options?: RunMessageStreamOptions,
  ) {
    const client = await this.getClient();
    const stream = await client.runs.messages.stream(runId, body, options);
    withClientUsageCost(stream, async () => {
      const run = await client.runs.retrieve(runId);
      return conversationCostModel(
        client,
        run.conversation_id ?? "default",
        run.agent_id,
      );
    });
    return stream;
  }

  async getConversationForkContext(
    conversationId: string,
    options: ConversationForkContextOptions,
  ) {
    const { getConversationForkContext } = await import(
      "@/backend/api/conversations"
    );
    return getConversationForkContext(
      await this.getClient(),
      conversationId,
      options,
    );
  }

  async forkConversation(
    conversationId: string,
    options?: ForkConversationOptions,
  ) {
    if (this.forkConversationOverride) {
      return this.forkConversationOverride(conversationId, options);
    }
    const { forkConversation } = await import("@/backend/api/conversations");
    return forkConversation(conversationId, options);
  }
}

export function getLocalBackendStorageDir(homeDir = homedir()): string {
  return getLocalBackendStorageDirFromPaths(homeDir);
}

function localBackendExecutionMode():
  | "deterministic"
  | "deterministic-reflection"
  | "pi" {
  const configuredMode = process.env.LETTA_LOCAL_BACKEND_EXECUTOR;
  if (configuredMode === "deterministic") return "deterministic";
  if (configuredMode === "deterministic-reflection") {
    return "deterministic-reflection";
  }
  return "pi";
}

function createExperimentalLocalBackend(): Backend {
  return new LocalBackend({
    storageDir: getLocalBackendStorageDir(),
    executionMode: localBackendExecutionMode(),
  });
}

function createBackendForMode(mode: BackendMode): Backend {
  return mode === "local" ? createExperimentalLocalBackend() : new APIBackend();
}

function createInitialBackend(): Backend {
  return createBackendForMode(resolveBackendMode());
}

let backend: Backend | null = null;

export function getBackend(): Backend {
  backend ??= createInitialBackend();
  return backend;
}

export function getBackendForMode(mode: BackendMode): Backend {
  return createBackendForMode(mode);
}

export function configureBackendMode(mode: BackendMode): void {
  setConfiguredBackendMode(mode);
  process.env[LOCAL_BACKEND_EXPERIMENTAL_ENV] = mode === "local" ? "1" : "0";
  backend = createBackendForMode(mode);
}

export function configureEphemeralLocalBackend(): void {
  if (resolveBackendMode() !== "local") {
    throw new Error("Ephemeral local backend requires local backend mode");
  }

  const stateStorageDir = mkdtempSync(
    join(tmpdir(), "letta-code-ephemeral-local-"),
  );
  backend = new LocalBackend({
    storageDir: getLocalBackendStorageDir(),
    stateStorageDir,
    memfsEnabled: false,
    executionMode: localBackendExecutionMode(),
  });
  process.once("exit", () => {
    rmSync(stateStorageDir, { recursive: true, force: true });
  });
}

export function isLocalBackendEnabled(): boolean {
  return resolveBackendMode() === "local";
}

function devBackendStoreOptions() {
  return { storageDir: process.env.LETTA_CODE_DEV_BACKEND_DIR };
}

async function createPiDevBackend(): Promise<Backend> {
  const { FakeHeadlessBackend } = await import(
    "@/backend/dev/fake-headless-backend"
  );
  const { PiStreamAdapter } = await import("@/backend/dev/pi-stream-adapter");
  const { ProviderTurnExecutor } = await import(
    "@/backend/dev/provider-turn-executor"
  );
  return new FakeHeadlessBackend(
    "agent-fake-headless",
    new ProviderTurnExecutor(new PiStreamAdapter({})),
    devBackendStoreOptions(),
  );
}

export async function configureDevBackend(name: string): Promise<void> {
  switch (name) {
    case "fake-headless": {
      const { FakeHeadlessBackend } = await import(
        "@/backend/dev/fake-headless-backend"
      );
      backend = new FakeHeadlessBackend(
        undefined,
        undefined,
        devBackendStoreOptions(),
      );
      return;
    }
    case "fake-headless-tool-call": {
      const { FakeHeadlessBackend } = await import(
        "@/backend/dev/fake-headless-backend"
      );
      const { DeterministicToolCallExecutor } = await import(
        "@/backend/dev/headless-turn-executor"
      );
      backend = new FakeHeadlessBackend(
        "agent-fake-headless",
        new DeterministicToolCallExecutor(),
        devBackendStoreOptions(),
      );
      return;
    }
    case "fake-headless-provider": {
      const { FakeHeadlessBackend } = await import(
        "@/backend/dev/fake-headless-backend"
      );
      const { ProviderTurnExecutor } = await import(
        "@/backend/dev/provider-turn-executor"
      );
      backend = new FakeHeadlessBackend(
        "agent-fake-headless",
        new ProviderTurnExecutor(),
        devBackendStoreOptions(),
      );
      return;
    }
    case "fake-headless-pi": {
      backend = await createPiDevBackend();
      return;
    }
    default:
      throw new Error(`Unknown --dev-backend value "${name}"`);
  }
}

export function __testSetBackend(nextBackend: Backend | null): void {
  backend = nextBackend ?? createInitialBackend();
}
