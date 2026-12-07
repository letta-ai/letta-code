import { randomUUID } from "node:crypto";
import {
  DEFAULT_PUBLISHED_RESULT_RETENTION_MS,
  updateSubagent,
} from "@/agent/subagent-state";
import type { SubagentConfig, SubagentResult } from "@/agent/subagents";
import type { spawnSubagent } from "@/agent/subagents/manager";
import {
  type AppServerClient,
  AppServerRequestTimeoutError,
} from "@/app-server-client";
import {
  type AgentSandboxOptions,
  CloudSandboxAccessDeniedError,
  ComputerResolutionError,
  type ResolvedSandboxEnvironment,
  WorkerSandboxExpiredError,
} from "@/backend/api/environments";
import { isCloudEnvironmentSelector } from "@/headless-environment-response";
import { isUnsupportedNodeVersion } from "@/runtime-version";
import {
  type ExternalWorkerFailureStage,
  reportExternalWorkerLaunchFailure,
} from "@/telemetry/error-reporting";
import type { SubagentSnapshot } from "@/types/protocol_v2";
import type { SubagentLaunchResult } from "@/types/subagent-protocol";
import { getErrorMessage as errorMessage } from "@/utils/error";
import type { ForwardedSkillFile } from "@/utils/forwarded-skill-files";
import { compareSemver } from "@/utils/version";
import { type AgentFile, remoteFileInput } from "./agent-files";
import {
  createExternalCodingAgentConfig,
  type ExternalCodingAgentMcpOptions,
  type ExternalCodingAgentType,
  formatExternalCodingAgentId,
  parseExternalCodingAgentId,
} from "./external-coding-agent";
import { prependParentContext } from "./external-fork-context";
import { runExternalTurn } from "./external-turn";
import {
  connectRemoteWorker,
  connectRemoteWorkerWithRetry,
  recoverRemoteLaunchWithRetry,
} from "./remote-connect-retry";
import {
  formatOutdatedComputerError,
  formatOutdatedNodeError,
  formatOutdatedSteeringError,
  formatRemoteStartupError,
} from "./remote-external-startup-errors";
import {
  type ParentScope,
  resolveCloudWorkerConnection,
  resolveExternalWorkerComputer,
  resolveQualifiedComputer,
  resolveRemoteLaunchWithRetry,
  toWorkerRuntimeScope,
} from "./remote-external-worker-computer";
import {
  classifyRemoteExternalWorkerControlError,
  OutdatedRemoteWorkerError,
} from "./remote-external-worker-control-errors";
import {
  RemoteFollowUpUnconfirmedError,
  sendRemoteFollowUpWithReconnect,
} from "./remote-follow-up-retry";
import { formatTaskCloudRepositories } from "./task-cloud-options";

export {
  formatOutdatedComputerError,
  formatRemoteStartupError,
} from "./remote-external-startup-errors";
export const REMOTE_EXTERNAL_WORKER_STOPPED = Symbol(
  "remote external worker stopped",
);

export type SpawnRemoteFollowTask = (args: {
  subagentType: string;
  config: SubagentConfig;
  prompt: string;
  description: string;
  model?: string;
  toolCallId?: string;
  parentScope: ParentScope;
  workerPersistsStatus?: boolean;
  deviceId: string;
  deps: { spawnSubagentImpl: typeof spawnSubagent };
}) => { taskId: string; outputFile: string; subagentId: string };

export interface RemoteExternalCodingAgentLaunch {
  files?: AgentFile[];
  type: ExternalCodingAgentType;
  computer: string;
  cloudOptions?: AgentSandboxOptions;
  prompt: string;
  forkContext?: boolean;
  description: string;
  model?: string;
  reasoningEffort?: string;
  mcp?: ExternalCodingAgentMcpOptions;
  forwardedSkills?: ForwardedSkillFile[];
  toolCallId?: string;
  parentScope: ParentScope;
  signal?: AbortSignal;
}

export interface RemoteExternalCodingAgentDeps {
  spawn: SpawnRemoteFollowTask;
  requestWorkerPersistence?: boolean;
  onOffline?: (deviceId: string) => Promise<void>;
  resolveComputer?: typeof resolveExternalWorkerComputer;
  connect?: (
    connectionId: string,
    parentScope: ParentScope,
  ) => Promise<AppServerClient>;
  reconnectDelayMs?: number;
  agentIdWaitMs?: number;
}

class RemoteWorkerLostError extends Error {}

const MAX_RECONNECT_DELAY_MS = 30_000;

class RemoteSubagentFollower {
  private latest: SubagentSnapshot | undefined;
  private client: AppServerClient | undefined;
  private detach: (() => void) | undefined;
  private wake = Promise.withResolvers<void>();
  private closed = false;
  private readonly stopping = new AbortController();
  private disconnected = false;
  private lost = false;
  private launched = false;

  constructor(
    private readonly scope: ParentScope,
    private readonly toolCallId: string,
    private readonly connect: () => Promise<AppServerClient>,
    private readonly reconnectDelayMs: number,
  ) {}

  attach(client: AppServerClient): void {
    this.detach?.();
    this.client = client;
    this.disconnected = false;
    const offMessage = client.onMessage((message) => {
      const seq = Reflect.get(message, "seq");
      if (typeof seq === "number") client.sendRaw({ type: "ack", seq });
      if (
        message.type !== "update_subagent_state" ||
        message.runtime?.agent_id !== this.scope.agentId ||
        message.runtime.conversation_id !== this.scope.conversationId
      )
        return;
      const snapshot = message.subagents.find(
        (entry) => entry.tool_call_id === this.toolCallId,
      );
      if (snapshot) this.latest = snapshot;
      else if (this.latest || this.launched) this.lost = true;
      this.wake.resolve();
    });
    const offDisconnect = client.onDisconnect(() => {
      this.disconnected = true;
      this.wake.resolve();
    });
    this.detach = () => {
      offMessage();
      offDisconnect();
    };
  }

  markLaunched(): void {
    this.launched = true;
  }

  readEvents(afterSeq: number) {
    const subagentId = this.latest?.subagent_id;
    if (!this.client || this.disconnected || !subagentId)
      return Promise.reject(new Error("Not connected"));
    return this.client.readSubagentEvents({
      runtime: {
        agent_id: this.scope.agentId,
        conversation_id: this.scope.conversationId,
      },
      subagent_id: subagentId,
      after_seq: afterSeq,
    });
  }

  hasSnapshot(): boolean {
    return this.latest !== undefined;
  }

  sync(client: AppServerClient) {
    return client.sync({
      runtime: {
        agent_id: this.scope.agentId,
        conversation_id: this.scope.conversationId,
      },
      recover_approvals: false,
    });
  }

  latestAgentId(): string | undefined {
    return this.latest?.agent_id ?? undefined;
  }

  async waitForAgentId(timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.latest?.agent_id) return this.latest.agent_id;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.closed || this.lost) break;
      await Promise.race([
        this.wake.promise,
        new Promise<void>((resolve) => setTimeout(resolve, remaining)),
      ]);
      this.wake = Promise.withResolvers<void>();
    }
    return this.latest?.agent_id ?? null;
  }

  disconnect(): void {
    this.detach?.();
    this.detach = undefined;
    this.client?.close();
    this.client = undefined;
  }

  close(): void {
    this.closed = true;
    this.disconnect();
    this.wake.resolve();
    this.stopping.abort();
  }

  private untilStopped<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const stop = signal
      ? AbortSignal.any([signal, this.stopping.signal])
      : this.stopping.signal;
    if (stop.aborted) return Promise.reject(stop.reason);
    return new Promise<T>((resolve, reject) => {
      const onStop = () => reject(stop.reason);
      stop.addEventListener("abort", onStop, { once: true });
      promise.then(resolve, reject).finally(() => {
        stop.removeEventListener("abort", onStop);
      });
    });
  }

  async waitForTerminal(
    signal: AbortSignal | undefined,
    onProgress: (snapshot: SubagentSnapshot) => void,
    onReconnect: () => void,
  ): Promise<SubagentSnapshot> {
    const onAbort = () => this.wake.resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
    let failedReconnects = 0;
    let disconnectedSince: number | undefined;
    try {
      while (true) {
        signal?.throwIfAborted();
        if (this.closed) throw new Error("Stopped following the subagent");
        const latest = this.latest;
        if (latest?.status === "completed" || latest?.status === "error")
          return latest;
        if (this.lost) throw new RemoteWorkerLostError();
        if (latest) onProgress(latest);
        if (this.disconnected) {
          disconnectedSince ??= Date.now();
          const offlineSince = disconnectedSince;
          this.wake = Promise.withResolvers<void>();
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            this.wake.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(
                resolve,
                Math.min(
                  this.reconnectDelayMs * (failedReconnects + 1),
                  MAX_RECONNECT_DELAY_MS,
                ),
              );
            }),
          ]);
          clearTimeout(timer);
          signal?.throwIfAborted();
          if (this.closed) throw new Error("Stopped following the subagent");
          try {
            const connecting = this.connect();
            const client = await this.untilStopped(connecting, signal).catch(
              (error: unknown) => {
                connecting.then(
                  (late) => late.close(),
                  () => {},
                );
                throw error;
              },
            );
            if (this.closed) {
              client.close();
              throw new Error("Stopped following the subagent");
            }
            this.attach(client);
            onReconnect();
            try {
              const synced = await this.untilStopped(this.sync(client), signal);
              if (!synced.success)
                throw new Error(
                  synced.error ?? "Could not sync remote worker state",
                );
            } catch (error) {
              this.disconnect();
              this.disconnected = true;
              throw error;
            }
            failedReconnects = 0;
            disconnectedSince = undefined;
          } catch (error) {
            failedReconnects++;
            if (
              Date.now() - offlineSince >=
              DEFAULT_PUBLISHED_RESULT_RETENTION_MS
            )
              throw new Error(`Lost connection: ${errorMessage(error)}`);
          }
          continue;
        }
        await this.wake.promise;
        this.wake = Promise.withResolvers<void>();
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export async function launchRemoteExternalCodingAgent(
  params: RemoteExternalCodingAgentLaunch,
  deps: RemoteExternalCodingAgentDeps,
): Promise<SubagentLaunchResult> {
  const { type, computer, parentScope } = params;
  if (type === "opencode" && isCloudEnvironmentSelector(computer)) {
    return {
      success: false,
      error:
        'OpenCode is not supported on computer: "cloud". Use claude-code, codex, cursor, or antigravity on cloud, or target a connected computer where opencode is installed.',
    };
  }
  const fail = (
    stage: ExternalWorkerFailureStage,
    error: string,
    errorCode?: string,
    httpStatus?: number | null,
  ): SubagentLaunchResult => {
    reportExternalWorkerLaunchFailure({
      stage,
      harness: type,
      computer: stage === "resolve_computer" ? undefined : computer,
      error,
      errorCode,
      httpStatus,
      agentId: parentScope.agentId,
      conversationId: parentScope.conversationId,
      toolCallId: params.toolCallId,
    });
    return { success: false, error };
  };
  let selected!: ResolvedSandboxEnvironment;
  let connectionId = "";
  let deviceId = "";
  let environmentId = "";
  let supportsSteering = false;
  let requestWorkerPersistence = false;
  let usesHarnessField = false;
  let supportsReasoningEffort = false;
  const resolveComputer = deps.resolveComputer ?? resolveExternalWorkerComputer;
  function configureComputer(resolved: {
    connectionId: string;
    environment: ResolvedSandboxEnvironment;
  }): string | undefined {
    const { metadata } = resolved.environment;
    if (metadata?.nodeVersion && isUnsupportedNodeVersion(metadata.nodeVersion))
      return formatOutdatedNodeError(computer, metadata.nodeVersion);
    const version = metadata?.lettaCodeVersion ?? "";
    if (metadata?.launch_subagent_notify_caller !== true)
      return formatOutdatedComputerError(type, computer);
    if (type === "antigravity" && (compareSemver(version, "0.34.71") ?? -1) < 0)
      return formatOutdatedComputerError(type, computer);
    requestWorkerPersistence =
      deps.requestWorkerPersistence === true &&
      metadata?.worker_persists_status === true;
    usesHarnessField =
      metadata?.external_fork_context === true ||
      (compareSemver(version, "0.34.40") ?? -1) >= 0;
    supportsReasoningEffort =
      metadata?.launch_subagent_reasoning_effort === true ||
      (compareSemver(version, "0.34.84") ?? -1) >= 0;
    selected = resolved.environment;
    connectionId = resolved.connectionId;
    deviceId = resolved.environment.deviceId;
    environmentId = resolved.environment.id;
    supportsSteering = metadata?.subagent_message === true;
    return undefined;
  }
  try {
    const outdated = configureComputer(
      await resolveComputer(computer, parentScope, params.cloudOptions),
    );
    if (outdated) return fail("outdated_computer", outdated);
  } catch (error) {
    if (error instanceof CloudSandboxAccessDeniedError)
      return { success: false, error: errorMessage(error) };
    const resolutionError =
      error instanceof ComputerResolutionError ? error : undefined;
    if (
      resolutionError?.offlineDeviceId &&
      !isCloudEnvironmentSelector(computer)
    )
      await deps.onOffline?.(resolutionError.offlineDeviceId);
    return fail(
      "resolve_computer",
      errorMessage(error),
      resolutionError?.code,
      resolutionError ? (resolutionError.httpStatus ?? null) : undefined,
    );
  }
  params.signal?.throwIfAborted();

  let launchPrompt = params.prompt;
  if (params.forkContext) {
    const prepared = await prependParentContext({
      prompt: launchPrompt,
      parentAgentId: parentScope.agentId,
      parentConversationId: parentScope.conversationId,
      signal: params.signal,
    });
    if ("error" in prepared) return fail("launch_request", prepared.error);
    launchPrompt = prepared.prompt;
  }

  const input = await remoteFileInput(
    params.files,
    launchPrompt,
    parentScope,
    selected,
    params.signal,
  );
  const connect = (id = connectionId) =>
    (deps.connect ?? connectRemoteWorker)(id, parentScope);
  const toolCallId = params.toolCallId ?? `remote-${randomUUID()}`;
  let client: AppServerClient;
  try {
    client = await connectRemoteWorkerWithRetry(connect, params.signal);
  } catch (error) {
    return fail("connect", `Can't reach ${computer}: ${errorMessage(error)}`);
  }
  const resolveFollower =
    !deps.resolveComputer && isCloudEnvironmentSelector(computer)
      ? resolveCloudWorkerConnection
      : resolveComputer;
  const createFollower = () =>
    new RemoteSubagentFollower(
      parentScope,
      toolCallId,
      async () =>
        connect((await resolveFollower(deviceId, parentScope)).connectionId),
      deps.reconnectDelayMs ?? 2_000,
    );
  let follower = createFollower();
  follower.attach(client);
  const { githubRepositories, sandboxSize } = params.cloudOptions ?? {};
  const runtime = toWorkerRuntimeScope(parentScope);
  const sendLaunch = (requestId: string) =>
    client.launchSubagent(
      {
        request_id: requestId,
        runtime,
        args: {
          ...(usesHarnessField
            ? { harness: type, fork_context: false }
            : { subagent_type: type }),
          ...input,
          description: params.description,
          ...(params.model ? { model: params.model } : {}),
          ...(supportsReasoningEffort && params.reasoningEffort
            ? { reasoning_effort: params.reasoningEffort }
            : {}),
          ...(params.mcp ? { mcp: params.mcp } : {}),
          ...(params.forwardedSkills && {
            forwarded_skills: params.forwardedSkills,
          }),
          ...(githubRepositories?.length && {
            cloud_skill_repositories: githubRepositories.map(
              ({ repo }) => repo,
            ),
          }),
        },
        tool_call_id: toolCallId,
        notify: "caller",
        ...(requestWorkerPersistence && {
          worker_persists_status: true as const,
          ...((githubRepositories?.length || sandboxSize) && {
            cloud_persistence: {
              repositories: formatTaskCloudRepositories(githubRepositories),
              sandbox_size: sandboxSize,
            },
          }),
        }),
      },
      githubRepositories?.length ? { timeoutMs: 330_000 } : undefined,
    );
  const launch = async (requestId = `launch-subagent-${randomUUID()}`) => {
    const { signal } = params;
    signal?.throwIfAborted();
    if (!signal || !githubRepositories?.length) return sendLaunch(requestId);
    const cancelled = Promise.withResolvers<never>();
    const stop = (agent_id: string) =>
      client
        .stopSubagent({ runtime, agent_id }, { timeoutMs: 5_000 })
        .catch(() => {});
    const abort = () => {
      void stop(requestId).then(() => cancelled.reject(signal.reason));
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const result = await Promise.race([
        sendLaunch(requestId),
        cancelled.promise,
      ]);
      if (signal.aborted && result.success && result.agent_id)
        await stop(result.agent_id);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  const requestId = `launch-subagent-${randomUUID()}`;
  let launched:
    | Awaited<ReturnType<AppServerClient["launchSubagent"]>>
    | undefined;
  try {
    try {
      launched = await launch(requestId);
    } catch (error) {
      params.signal?.throwIfAborted();
      follower.disconnect();
      const resolved = await resolveRemoteLaunchWithRetry({
        computer,
        deviceId,
        resolveNamed: () =>
          resolveComputer(
            params.forkContext ? deviceId : computer,
            parentScope,
          ),
        launchError: error,
        signal: params.signal,
        delayMs: deps.reconnectDelayMs,
      });
      if (
        (params.forkContext || params.files?.length) &&
        (resolved.environment.deviceId !== deviceId ||
          resolved.environment.id !== environmentId)
      )
        throw error;
      if (resolved.connectionId === connectionId) {
        const timedOut = error instanceof AppServerRequestTimeoutError;
        if (!timedOut && errorMessage(error) !== "App-server socket closed")
          throw error;
        await recoverRemoteLaunchWithRetry(
          connect,
          async (reconnected) => {
            client = reconnected;
            follower.attach(client);
            const synced = await follower.sync(client);
            params.signal?.throwIfAborted();
            if (!synced.success)
              throw new Error(
                synced.error ?? "Could not recover remote launch state",
              );
            if (follower.hasSnapshot()) return;
            if (timedOut) throw error;
            launched = await launch(requestId);
          },
          () => follower.disconnect(),
          params.signal,
          deps.reconnectDelayMs,
        );
      } else {
        follower.close();
        const outdated = configureComputer(resolved);
        if (outdated) return fail("outdated_computer", outdated);
        params.signal?.throwIfAborted();
        client = await connect();
        follower = createFollower();
        follower.attach(client);
        launched = await launch();
      }
    }
  } catch (error) {
    follower.close();
    params.signal?.throwIfAborted();
    const message = errorMessage(error);
    const errorCode =
      error instanceof ComputerResolutionError
        ? error.code
        : error instanceof AppServerRequestTimeoutError
          ? "launch_timeout"
          : message === "App-server socket closed"
            ? "socket_closed"
            : undefined;
    if (
      errorCode === "computer_offline" &&
      !isCloudEnvironmentSelector(computer)
    )
      await deps.onOffline?.(deviceId);
    return fail(
      "launch_request",
      `Couldn't launch ${type} on ${computer}: ${message}`,
      errorCode,
    );
  }
  if (launched && !launched.success) {
    follower.close();
    return fail(
      "launch_rejected",
      launched.error_code
        ? formatRemoteStartupError(type, computer, launched.error_code)
        : `Couldn't launch ${type} on ${computer}: ${launched.error}`,
      launched.error_code,
    );
  }

  follower.markLaunched();
  const qualify = (nativeAgentId: string | null | undefined) => {
    const parsed = nativeAgentId
      ? parseExternalCodingAgentId(nativeAgentId)
      : null;
    return parsed && !parsed.computer
      ? formatExternalCodingAgentId(parsed.type, parsed.sessionId, deviceId)
      : null;
  };
  const launchedAgentId = qualify(launched?.agent_id);
  const qualifiedAgentId = supportsSteering
    ? (launchedAgentId ??
      qualify(await follower.waitForAgentId(deps.agentIdWaitMs ?? 2_000)))
    : null;
  const workerAgentId = () =>
    qualify(follower.latestAgentId()) ??
    qualifiedAgentId ??
    launchedAgentId ??
    "";

  const { taskId, outputFile, subagentId } = deps.spawn({
    subagentType: type,
    config: createExternalCodingAgentConfig(type),
    prompt: params.prompt,
    description: params.description,
    model: params.model,
    toolCallId: params.toolCallId,
    parentScope,
    deviceId,
    workerPersistsStatus: launched
      ? launched.worker_persists_status
      : requestWorkerPersistence,
    deps: {
      spawnSubagentImpl: async (_type, _prompt, model, subagentId, signal) => {
        const startedAt = Date.now();
        updateSubagent(subagentId, { status: "running" });
        try {
          return await runExternalTurn({
            mode: "follow",
            follower,
            subagentId,
            signal,
            agentId: workerAgentId,
            model,
            fallbackError: `${type} failed on ${computer}`,
            startedAt,
          });
        } catch (error) {
          const remoteWorkerStopped =
            signal?.reason === REMOTE_EXTERNAL_WORKER_STOPPED;
          return {
            agentId: workerAgentId(),
            model,
            report: "",
            success: false,
            error:
              error instanceof RemoteWorkerLostError && !signal?.aborted
                ? `The ${type} worker on ${computer} is no longer listed: it may have finished while this session was disconnected (results are kept for 30 minutes), or the listener restarted. Check ${computer} or launch it again if the work is still needed.`
                : remoteWorkerStopped
                  ? `Stopped the ${type} worker on ${computer}.`
                  : `${signal?.aborted ? "Stopped following this subagent" : errorMessage(error)}. The ${type} worker may still be running on ${computer}.`,
            durationMs: Date.now() - startedAt,
          } satisfies SubagentResult;
        } finally {
          follower.close();
        }
      },
    },
  });
  if (qualifiedAgentId)
    updateSubagent(subagentId, { agentId: qualifiedAgentId });
  return {
    success: true,
    task_id: taskId,
    output_file: outputFile,
    agent_id: qualifiedAgentId,
    conversation_id: null,
  };
}

export interface RemoteExternalCodingAgentControl {
  signal?: AbortSignal;
  files?: AgentFile[];
  agentId: string;
  message?: string;
  toolCallId?: string;
  parentScope: ParentScope;
}

export interface RemoteExternalCodingAgentControlDeps {
  reconnectDelayMs?: number;
  resolveComputer?: typeof resolveQualifiedComputer;
  connect?: RemoteExternalCodingAgentDeps["connect"];
  track?: (args: {
    type: ExternalCodingAgentType;
    agentId: string;
    message: string;
    parentScope: ParentScope;
    completion: Promise<SubagentResult>;
    interrupt: (reason?: unknown) => Promise<void>;
  }) => { taskId: string; outputFile: string; subagentId: string };
}

async function connectQualifiedTarget(
  { agentId, parentScope }: RemoteExternalCodingAgentControl,
  deps: RemoteExternalCodingAgentControlDeps,
  operation: "message" | "stop",
) {
  const target = parseExternalCodingAgentId(agentId);
  if (!target?.computer || target.type === "opencode")
    throw new Error(`Invalid remote external coding agent ID: ${agentId}`);
  const { computer, type, sessionId } = target;
  const source = type === "claude-code" ? "claude_code" : type;
  const resolve = () =>
    (deps.resolveComputer ?? resolveQualifiedComputer)(
      computer,
      parentScope,
      true,
      operation === "message" &&
        (source === "codex" || source === "claude_code")
        ? { source, sessionId }
        : undefined,
    );
  const resolved = await resolve();
  if (resolved.environment.metadata?.subagent_message !== true)
    throw new Error(formatOutdatedSteeringError(target.computer));
  return {
    target,
    resolve,
    environment: resolved.environment,
    client: await connectRemoteWorkerWithRetry(() =>
      (deps.connect ?? connectRemoteWorker)(resolved.connectionId, parentScope),
    ),
  };
}

export async function stopRemoteExternalCodingAgent(
  params: Omit<RemoteExternalCodingAgentControl, "message" | "toolCallId">,
  deps: RemoteExternalCodingAgentControlDeps = {},
): Promise<{ stopped: boolean }> {
  const requestId = `subagent-stop-${randomUUID()}`;
  let connected: Awaited<ReturnType<typeof connectQualifiedTarget>>;
  try {
    connected = await connectQualifiedTarget(params, deps, "stop");
  } catch (error) {
    if (error instanceof WorkerSandboxExpiredError) return { stopped: false };
    throw error;
  }
  const { target, client } = connected;
  try {
    const response = await client.stopSubagent({
      request_id: requestId,
      runtime: toWorkerRuntimeScope(params.parentScope),
      agent_id: formatExternalCodingAgentId(target.type, target.sessionId),
    });
    if (!response.success) throw new Error(response.error ?? "Stop failed");
    if (!response.cleanup_confirmed)
      throw new Error(
        "The remote listener did not confirm process cleanup; update that listener and retry",
      );
    return { stopped: response.stopped };
  } finally {
    client.close();
  }
}

export async function sendRemoteExternalCodingAgentMessage(
  params: RemoteExternalCodingAgentControl & { message: string },
  deps: RemoteExternalCodingAgentControlDeps = {},
): Promise<{
  delivery: "steered" | "queued" | "resumed";
  taskId?: string;
  outputFile?: string;
}> {
  try {
    return await deliverRemoteExternalCodingAgentMessage(params, deps);
  } catch (failure) {
    const error =
      failure instanceof RemoteFollowUpUnconfirmedError
        ? (failure.cause ?? failure)
        : failure;
    if (
      params.signal?.aborted ||
      error instanceof WorkerSandboxExpiredError ||
      error instanceof CloudSandboxAccessDeniedError
    )
      throw failure;
    const target = parseExternalCodingAgentId(params.agentId);
    reportExternalWorkerLaunchFailure({
      stage:
        error instanceof OutdatedRemoteWorkerError
          ? "outdated_computer"
          : "follow_up",
      harness: target?.type ?? "unknown",
      computer: target?.computer,
      error,
      errorCode: classifyRemoteExternalWorkerControlError(error),
      agentId: params.parentScope.agentId,
      conversationId: params.parentScope.conversationId,
      toolCallId: params.toolCallId,
    });
    throw failure;
  }
}

async function deliverRemoteExternalCodingAgentMessage(
  params: RemoteExternalCodingAgentControl & { message: string },
  deps: RemoteExternalCodingAgentControlDeps,
): Promise<{
  delivery: "steered" | "queued" | "resumed";
  taskId?: string;
  outputFile?: string;
}> {
  params.signal?.throwIfAborted();
  const requestId = `subagent-message-${randomUUID()}`;
  const { target, client, environment, resolve } = await connectQualifiedTarget(
    params,
    deps,
    "message",
  );
  const toolCallId = params.toolCallId ?? `remote-followup-${randomUUID()}`;
  const connect = async () => {
    const resolved = await resolve();
    params.signal?.throwIfAborted();
    if (
      params.files?.length &&
      (resolved.environment.id !== environment.id ||
        resolved.environment.deviceId !== environment.deviceId)
    )
      throw new Error("File destination changed before dispatch");
    return (deps.connect ?? connectRemoteWorker)(
      resolved.connectionId,
      params.parentScope,
    );
  };
  const follower = new RemoteSubagentFollower(
    params.parentScope,
    toolCallId,
    connect,
    2_000,
  );
  follower.attach(client);
  const bareAgentId = formatExternalCodingAgentId(
    target.type,
    target.sessionId,
  );
  let response: Awaited<ReturnType<AppServerClient["sendSubagentMessage"]>>;
  try {
    const input = await remoteFileInput(
      params.files,
      params.message,
      params.parentScope,
      environment,
      params.signal,
    );
    params.signal?.throwIfAborted();
    response = await sendRemoteFollowUpWithReconnect(
      client,
      {
        request_id: requestId,
        runtime: toWorkerRuntimeScope(params.parentScope),
        agent_id: bareAgentId,
        message: input.prompt,
        ...(input.file_paths && { file_paths: input.file_paths }),
        tool_call_id: toolCallId,
      },
      connect,
      (reconnected) => follower.attach(reconnected),
      target.computer as string,
      params.signal,
      deps.reconnectDelayMs,
    );
  } catch (error) {
    follower.close();
    throw error;
  }
  if (!response.success) {
    follower.close();
    const lettaCodeVersion = environment.metadata?.lettaCodeVersion;
    if (
      response.error === "Subagent does not belong to this conversation" &&
      (compareSemver(lettaCodeVersion ?? "", "0.34.54") ?? -1) < 0
    ) {
      throw new OutdatedRemoteWorkerError(
        `${target.computer} is running Letta Code ${lettaCodeVersion ?? "(unknown version)"}, which doesn't keep track of finished or restarted workers, so it can't resume this one. Update Letta Code on ${target.computer}, or launch a new worker.`,
      );
    }
    throw new Error(response.error);
  }
  if (response.delivery === "steered" || response.delivery === "queued") {
    follower.close();
    return { delivery: response.delivery };
  }
  follower.markLaunched();
  const stopFollowing = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, stopFollowing.signal])
    : stopFollowing.signal;
  const localTask = Promise.withResolvers<string>();
  const completion = localTask.promise
    .then((subagentId) =>
      runExternalTurn({
        mode: "follow",
        follower,
        subagentId,
        signal,
        agentId: () => bareAgentId,
        fallbackError: "Remote follow-up failed",
      }),
    )
    .finally(() => follower.close());
  const interrupt = async (reason?: unknown) => {
    stopFollowing.abort(new Error("Stopped following the remote worker"));
    if (reason === REMOTE_EXTERNAL_WORKER_STOPPED) return;
    const resolved = await (deps.resolveComputer ?? resolveQualifiedComputer)(
      target.computer as string,
      params.parentScope,
      true,
    );
    const stopClient = await (deps.connect ?? connectRemoteWorker)(
      resolved.connectionId,
      params.parentScope,
    );
    try {
      await stopClient.stopSubagent({
        runtime: {
          agent_id: params.parentScope.agentId,
          conversation_id: params.parentScope.conversationId,
        },
        agent_id: bareAgentId,
      });
    } finally {
      stopClient.close();
    }
  };
  const track = deps.track;
  if (!track) {
    follower.close();
    throw new Error("Remote follow-up tracking is unavailable");
  }
  let tracked: ReturnType<NonNullable<typeof deps.track>>;
  try {
    tracked = track({
      type: target.type,
      agentId: params.agentId,
      message: params.message,
      parentScope: params.parentScope,
      completion,
      interrupt,
    });
    localTask.resolve(tracked.subagentId);
  } catch (error) {
    localTask.reject(error);
    void completion.catch(() => undefined);
    try {
      await interrupt();
    } catch {}
    follower.close();
    throw error;
  }
  return {
    delivery: "resumed",
    taskId: tracked.taskId,
    outputFile: tracked.outputFile,
  };
}
