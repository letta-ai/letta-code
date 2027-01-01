import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { SubagentResult } from "@/agent/subagents";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { getBlockedCommands } from "@/permissions/org-command-policy";
import { MCP_RELAY_ENV_NAMES } from "@/utils/mcp-relay-env";
import { withNativeCliPath } from "@/utils/native-cli-env";
import {
  discoverCodexMcpConfig,
  type discoverMcpServers,
} from "./cloud-tools-config";
import { CodexAppServerClient } from "./codex-app-server-client";
import {
  asRecord,
  CAPACITY_RETRY_DELAYS_MS,
  capacityResult,
  errorMessage,
  readString,
  textInput,
} from "./codex-app-server-payloads";
import type { JsonRpcMessage } from "./codex-app-server-requests";
import {
  type CodexTransportFactory,
  spawnCodexTransport,
} from "./codex-app-server-transport";
import { codexCatalogFallback } from "./codex-catalog-recovery";
import {
  assertCodexReasoningEffort,
  readCodexModelCatalog,
  readCodexReasoningEfforts,
} from "./codex-model-catalog";
import { SessionCreations } from "./codex-session-creation";
import {
  type TurnMessage,
  TurnSteers,
  withSessionLock,
} from "./codex-steer-receipt";
import {
  handleNotification,
  type ReportedText,
  type TurnOutcome,
  type TurnState,
} from "./codex-turn-events";
import {
  CodexTurnLifecycle,
  type CodexTurnLifecycleOptions,
} from "./codex-turn-lifecycle";
import {
  prepareCodexPolicyHome,
  withCommandPolicyNotice,
} from "./external-command-policy";
import {
  assertCodexSignedIn,
  codexTraceEnabled,
  traceCodexLaunch,
} from "./external-llm-trace-launch";
import { updateExternalTraceTask } from "./external-llm-trace-session";
import type {
  ExternalTextListener,
  ExternalToolCallListener,
  ExternalWorkerListeners,
} from "./external-tool-call";
import { withExternalWorkerSessionId } from "./external-worker-session-prompt";

interface CodexSession extends TurnState {
  discoverMcp: boolean;
  cwd: string;
  parentAgentId: string;
  model?: string;
  modelProvider?: string;
  reasoningEfforts?: Awaited<ReturnType<typeof readCodexReasoningEfforts>>;
  execution?: CodexTurnLifecycle;
  stopping?: Promise<void>;
  startLock: Promise<void>;
  pendingNotifications?: JsonRpcMessage[];
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTimeoutMs: number;
  sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

export interface CodexTurnOptions
  extends CodexTurnLifecycleOptions,
    Pick<ExternalWorkerListeners, "onToolResult" | "onReasoning"> {
  imagePaths?: string[];
  prompt: string;
  cwd: string;
  skillRoots?: string[];
  reasoningEffort?: string;
  mcpReminder?: string;
  signal?: AbortSignal;
  resumeThreadId?: string;
  onStarted?: (threadId: string, turnId: string) => void;
  onToolCall?: ExternalToolCallListener;
  onText?: ExternalTextListener;
  beforeStart?: (threadId: string) => Promise<void>;
}

export interface CodexTurnHandle {
  threadId: string;
  turnId: string;
  completion: Promise<SubagentResult>;
  interrupt: () => Promise<void>;
}

export interface CodexMessageReceipt {
  mode: "steered" | "new_turn" | "continued";
  lifecycle?: SubagentLifecycle;
  queued?: boolean;
  threadId: string;
  turnId: string;
  completion?: Promise<SubagentResult>;
  interrupt?: () => Promise<void>;
}

export interface CodexAppServerDependencies {
  createTransport?: CodexTransportFactory;
  discoverMcpServers?: typeof discoverMcpServers;
  createTrace?: typeof import("./external-llm-trace-session").createTraceSession;
  env?: NodeJS.ProcessEnv;
  idleTimeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

const sessions = new Map<string, CodexSession>();
const sessionCreations = new SessionCreations<CodexSession>();
const sessionConfigs = new WeakMap<
  CodexSession,
  Awaited<ReturnType<typeof readSessionConfig>>
>();
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

export { listCodexModels } from "./codex-model-catalog";
export { CODEX_NOT_SIGNED_IN_ERROR } from "./external-llm-trace-launch";

function failSession(session: CodexSession, error: Error): void {
  clearIdleSessionCleanup(session);
  if (sessions.get(session.threadId) === session)
    sessions.delete(session.threadId);
  const waiter = session.activeWaiter;
  session.activeTurnId = undefined;
  session.activeWaiter = undefined;

  if (!waiter) {
    if (session.execution?.lifecycle.waiting) session.execution.fail(error);
    return;
  }
  const unconfirmed = waiter.steers.unconfirmed;
  waiter.steers.cancel(error);
  waiter.resolve({
    result: {
      agentId: `codex_${session.threadId}`,
      runtimeSessionId: session.threadId,
      model: waiter.model,
      report: waiter.latestAgentMessage ?? "",
      success: false,
      error: unconfirmed
        ? `Queued message delivery failed: ${error.message}`
        : error.message,
      durationMs: Date.now() - waiter.startedAt,
    },
    capacityFailure: false,
    ranTool: waiter.ranTool,
    steered: waiter.steers.steered,
  });
}

function replayPendingNotifications(session: CodexSession): void {
  const pending = session.pendingNotifications;
  session.pendingNotifications = undefined;
  for (const message of pending ?? []) handleNotification(session, message);
  if (!session.stopping && session.activeWaiter && session.client.closeError)
    failSession(session, session.client.closeError);
}

function clearIdleSessionCleanup(session: CodexSession): void {
  if (!session.idleTimer) return;
  clearTimeout(session.idleTimer);
  session.idleTimer = undefined;
}

function disposeSession(session: CodexSession): void {
  clearIdleSessionCleanup(session);
  if (sessions.get(session.threadId) === session)
    sessions.delete(session.threadId);
  session.client.dispose();
}

function scheduleIdleSessionCleanup(session: CodexSession): void {
  clearIdleSessionCleanup(session);
  session.idleTimer = setTimeout(
    () => disposeSession(session),
    session.idleTimeoutMs,
  );
  session.idleTimer.unref?.();
}

async function readSessionConfig(
  options: CodexTurnOptions,
  env: NodeJS.ProcessEnv,
  mcp: Awaited<ReturnType<typeof discoverCodexMcpConfig>>,
) {
  const home = resolve(
    options.cwd,
    env.CODEX_HOME || resolve(env.HOME || homedir(), ".codex"),
  );
  const files = Promise.all(
    ["auth.json", "config.toml"].map(async (file) => {
      const info = await stat(resolve(home, file)).catch(() => undefined);
      return info && [info.ino, info.mtimeMs, info.size];
    }),
  );
  return {
    home,
    cwd: options.cwd,
    model: options.model,
    skillRoots: options.skillRoots?.slice(),
    parentAgentId: options.parentAgentId,
    actingUserId: options.traceContext?.actingUserId ?? null,
    conversationId: options.traceContext?.parent_conversation_id,
    secretValues: options.traceContext?.secretValues?.slice(),
    tracing: codexTraceEnabled(env),
    openaiKey: env.OPENAI_API_KEY,
    codexKey: env.CODEX_API_KEY,
    baseUrl: env.OPENAI_BASE_URL,
    relayEnv: MCP_RELAY_ENV_NAMES.map((name) => env[name]),
    mcpArgs: mcp?.args.slice(),
    browserConfig: mcp?.browserConfig,
    files: await files,
  };
}

function discoverServers(
  deps: CodexAppServerDependencies,
  env: NodeJS.ProcessEnv,
  cwd: string,
) {
  return deps.createTransport && !deps.discoverMcpServers
    ? undefined
    : discoverCodexMcpConfig(env, cwd, deps.discoverMcpServers);
}

async function createSession(
  options: CodexTurnOptions,
  deps: CodexAppServerDependencies,
): Promise<CodexSession> {
  const { signal, reasoningEffort, threadName, cwd, resumeThreadId } = options;
  signal?.throwIfAborted();
  const env = withNativeCliPath({
    ...(deps.env ?? process.env),
    AGENT_ID: options.parentAgentId,
    LETTA_AGENT_ID: options.parentAgentId,
    LETTA_SESSION_ID: resumeThreadId,
  });
  if (getBlockedCommands().length) await prepareCodexPolicyHome(env, cwd);
  let session: CodexSession | undefined;
  const closedThreads = new Set<string>();
  let client: CodexAppServerClient | undefined;
  let trace: Awaited<ReturnType<typeof traceCodexLaunch>>;
  const closeTrace = () => {
    void trace?.close().catch(() => undefined);
    trace = undefined;
  };
  const spawn = deps.createTransport ?? spawnCodexTransport;
  let mcpConfigArgs: string[] = [];
  let pendingConfig: ReturnType<typeof readSessionConfig> | undefined;
  const makeClient = async (configArgs: string[]) => {
    signal?.throwIfAborted();
    const created = spawn({ configArgs, cwd, env });
    const transport = created instanceof Promise ? await created : created;
    if (signal?.aborted) {
      transport.kill?.();
      signal.throwIfAborted();
    }
    const owner = new CodexAppServerClient(
      transport,
      (message) => {
        if (!session) {
          const id = readString(message.params, "threadId");
          if (message.method === "thread/closed" && id) closedThreads.add(id);
          return;
        }
        if (session.client !== owner || session.stopping) return;
        if (
          !handleNotification(session, message) &&
          session.pendingNotifications
        ) {
          if (session.pendingNotifications.length >= 4096)
            owner.dispose(
              new Error("Too many notifications before turn start"),
            );
          else session.pendingNotifications.push(message);
        }
      },
      (error) => {
        if (client === owner) closeTrace();
        if (session?.client === owner && !session.stopping)
          failSession(session, error);
      },
    );
    return owner;
  };
  const cancelled = Promise.withResolvers<never>();
  const abort = () => {
    cancelled.reject(signal?.reason);
    client?.dispose();
  };
  const connect = async () => {
    const discovery = discoverServers(deps, env, cwd);
    const context =
      (!deps.createTransport || deps.createTrace) && codexTraceEnabled(env)
        ? options.traceContext
        : undefined;
    if (context) {
      client = await makeClient([]);
      await client.initialize();
      signal?.throwIfAborted();
      const launched = await traceCodexLaunch(
        context,
        env,
        client,
        resumeThreadId,
        deps.createTrace,
      );
      if (launched) {
        client.dispose();
        client = undefined;
        trace = launched;
        if (signal?.aborted) closeTrace();
      }
    }
    const mcp = discovery && (await discovery);
    signal?.throwIfAborted();
    pendingConfig = readSessionConfig(options, deps.env ?? process.env, mcp);
    mcpConfigArgs = mcp?.args ?? [];
    if (client && !mcpConfigArgs.length) return client;
    client?.dispose();
    closedThreads.clear();
    Object.assign(env, mcp?.browserEnv);
    client = await makeClient([...mcpConfigArgs, ...(trace?.args ?? [])]);
    await client.initialize();
    if (!context) await assertCodexSignedIn(client);
    return client;
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    client = await Promise.race([connect(), cancelled.promise]);
    signal?.throwIfAborted();
    const setSkillRoots = (client: CodexAppServerClient) =>
      client
        .request("skills/extraRoots/set", {
          extraRoots: options.skillRoots,
        })
        .catch((error) => {
          if (error.code !== -32601) throw error;
        });
    if (options.skillRoots?.length) await setSkillRoots(client);
    const method = resumeThreadId ? "thread/resume" : "thread/start";
    const params = {
      model: options.model,
      config: {
        "features.concurrent_reasoning_summaries": true,
        model_reasoning_effort: reasoningEffort,
        ...(mcpConfigArgs.length && { mcp_optional_startup_grace_ms: 10_000 }),
      },
      developerInstructions:
        withCommandPolicyNotice(options.mcpReminder) || undefined,
      cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ...(resumeThreadId && { threadId: resumeThreadId, excludeTurns: true }),
    };
    let response: Record<string, unknown>;
    try {
      response = await client.request(method, params);
    } catch (error) {
      const fallback = await codexCatalogFallback(client, env, signal, {
        error,
        resumeThreadId,
        upstream: trace?.upstream,
      });
      if (!fallback) throw error;
      const previous = client;
      client = await makeClient([
        ...mcpConfigArgs,
        ...(trace?.args ?? []),
        ...fallback.configArgs,
      ]);
      previous.dispose();
      closedThreads.clear();
      await client.initialize();
      if (options.skillRoots?.length) await setSkillRoots(client);
      if (fallback.needsResumeModel && !params.model) {
        params.model = fallback.savedModel;
        if (!params.model) {
          const models = await readCodexModelCatalog(client);
          const preferred =
            models.find((model) => asRecord(model)?.isDefault === true) ??
            models[0];
          params.model =
            readString(preferred, "model") ?? readString(preferred, "id");
          if (!params.model) throw error;
        }
      }
      response = await client.request(method, params);
    }
    const model = readString(response, "model") ?? options.model;
    const modelProvider = readString(response, "modelProvider");
    let reasoningEfforts: CodexSession["reasoningEfforts"];
    if (reasoningEffort !== undefined) {
      reasoningEfforts = await readCodexReasoningEfforts(
        client,
        model,
        modelProvider,
      );
      assertCodexReasoningEffort(reasoningEffort, reasoningEfforts);
    }
    signal?.throwIfAborted();
    const thread = asRecord(response.thread);
    const threadId = readString(thread, "id");
    if (!threadId)
      throw new Error("Codex app-server returned no native thread ID");
    const config = await pendingConfig;
    signal?.throwIfAborted();
    if (client.closeError) throw client.closeError;
    if (closedThreads.has(threadId)) throw new Error("Codex thread closed");
    if (resumeThreadId && threadId !== resumeThreadId)
      throw new Error("Codex resumed a different thread");
    const returnedCwd =
      readString(response, "cwd") ?? readString(thread, "cwd");
    if (returnedCwd && resolve(returnedCwd) !== resolve(cwd)) {
      const expected = await realpath(cwd).catch(() => resolve(cwd));
      const actual = await realpath(returnedCwd).catch(() =>
        resolve(returnedCwd),
      );
      if (actual !== expected)
        throw new Error("Codex returned a different working directory");
      signal?.throwIfAborted();
    }
    trace?.setSessionId(threadId);
    if (threadName && !resumeThreadId)
      void client.requestOptional("thread/name/set", {
        threadId,
        name: threadName,
      });
    session = {
      discoverMcp: !deps.createTransport || !!deps.discoverMcpServers,
      threadId,
      client,
      cwd,
      parentAgentId: options.parentAgentId,
      model,
      modelProvider,
      reasoningEfforts,
      startLock: Promise.resolve(),
      finishedTurns: new Set(),
      idleTimeoutMs: deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      sleep:
        deps.sleep ??
        ((ms, signal) =>
          sleep(ms, undefined, { signal }).catch((error) => {
            if (!signal.aborted) throw error;
          })),
    };
    if (config) sessionConfigs.set(session, config);
    sessions.set(threadId, session);
    return session;
  } catch (error) {
    client?.dispose();
    closeTrace();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

interface TurnAttempt {
  turnId: string;
  outcome: Promise<TurnOutcome>;
}

type TurnListenerOptions = Pick<
  CodexTurnOptions,
  | "onToolCall"
  | "onText"
  | "onToolResult"
  | "onReasoning"
  | "reasoningEffort"
  | "imagePaths"
> & { clientUserMessageId?: string };

type TurnListeners = TurnListenerOptions & {
  reportedText: ReportedText;
};

async function startTurnAttempt(
  session: CodexSession,
  message: TurnMessage,
  startedAt: number,
  listeners: TurnListeners,
  execution: CodexTurnLifecycle,
): Promise<TurnAttempt> {
  if (session.activeTurnId) {
    throw new Error("Codex thread already has an active turn");
  }
  clearIdleSessionCleanup(session);
  session.pendingNotifications = [];
  const summary = await session.client.readReasoningSummary(session.cwd);
  if (session.stopping || execution.lifecycle.outcome)
    throw new Error("Codex turn cancelled");
  const response = await session.client
    .request("turn/start", {
      threadId: session.threadId,
      ...message,
      effort: listeners.reasoningEffort,
      summary,
      cwd: session.cwd,
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    })
    .catch((error) => {
      session.pendingNotifications = undefined;
      throw error;
    });
  if (session.stopping || execution.lifecycle.outcome)
    throw new Error("Codex turn cancelled");
  const turnId = readString(response.turn, "id");
  if (!turnId || session.finishedTurns.has(turnId)) {
    const error = new Error(
      turnId
        ? "Codex returned a finished turn"
        : "Codex app-server returned no native turn ID",
    );
    session.client.dispose(error);
    throw error;
  }
  const outcome = new Promise<TurnOutcome>((resolve) => {
    session.activeTurnId = turnId;
    session.activeWaiter = {
      steers: new TurnSteers(message.clientUserMessageId),
      activeCommands: new Set(),
      completedItems: new Set(),
      deltas: new Map(),
      turnId,
      execution,
      resolve,
      startedAt,
      model: session.model,
      onToolCall: listeners.onToolCall,
      seenToolCallIds: new Set(),
      onText: listeners.onText,
      onToolResult: listeners.onToolResult,
      onReasoning: listeners.onReasoning,
      reportedText: listeners.reportedText,
      textFromEarlierAttempts: new Set(listeners.reportedText.texts),
      ranTool: false,
      errors: [],
    };
  });
  const status = readString(response.turn, "status");
  if (status === "completed" || status === "failed" || status === "interrupted")
    session.pendingNotifications.push({
      method: "turn/completed",
      params: response,
    });
  return { turnId, outcome };
}

async function startTurnUnlocked(
  session: CodexSession,
  prompt: string,
  signal: AbortSignal | undefined,
  onStarted: CodexTurnOptions["onStarted"],
  options: TurnListenerOptions,
  execution: CodexTurnLifecycle,
): Promise<CodexTurnHandle> {
  const startedAt = Date.now();
  const listeners: TurnListeners = {
    ...options,
    reportedText: { itemIds: new Set(), texts: new Set() },
  };
  const abortStartup = () => session.client.dispose();
  signal?.addEventListener("abort", abortStartup, { once: true });
  let input = {
    clientUserMessageId: options.clientUserMessageId ?? randomUUID(),
    input: textInput(prompt, listeners.imagePaths),
  };
  const first = await startTurnAttempt(
    session,
    input,
    startedAt,
    listeners,
    execution,
  ).finally(() => signal?.removeEventListener("abort", abortStartup));
  signal?.throwIfAborted();
  const cancelled = new AbortController();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  onStarted?.(session.threadId, first.turnId);
  replayPendingNotifications(session);
  const interrupt = async () => {
    if (session.execution !== execution || execution.lifecycle.outcome) return;
    if (cancelled.signal.aborted) return session.stopping;
    cancelled.abort();
    const waiter = session.activeWaiter;
    if (execution.lifecycle.waiting || session.pendingNotifications)
      return stopSession(session);
    if (!waiter) return;
    waiter.interrupted = true;
    escalation = setTimeout(() => {
      if (session.activeWaiter === waiter)
        void stopSession(session).catch((error) => execution.fail(error));
    }, 5_000);
    escalation.unref?.();
    try {
      await session.client.request("turn/interrupt", {
        threadId: session.threadId,
        turnId: waiter.turnId,
      });
    } catch {
      if (session.activeWaiter === waiter) await stopSession(session);
    }
  };
  const abort = () => void interrupt().catch((error) => execution.fail(error));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const finish = (result: SubagentResult, turnId: string) => {
    execution.finish(
      result,
      turnId,
      cancelled.signal.aborted || signal?.aborted,
    );
    return execution.completion;
  };
  void (async () => {
    let attempt = first;
    let retry = 0;
    const running = () =>
      !cancelled.signal.aborted &&
      !signal?.aborted &&
      !execution.lifecycle.outcome &&
      !session.stopping;
    for (;;) {
      const outcome = await attempt.outcome;
      clearTimeout(escalation);
      if (session.stopping || outcome.interruptedWithCommands) {
        await stopSession(session);
        return;
      }
      const queued = outcome.queued && (await outcome.queued);
      if (queued?.[0] && running()) {
        input = {
          clientUserMessageId: queued[0].clientUserMessageId,
          input: queued.flatMap((message) => message.input),
        };
        retry = 0;
      } else {
        if (!outcome.capacityFailure)
          return finish(outcome.result, attempt.turnId);
        const delay = CAPACITY_RETRY_DELAYS_MS[retry++];
        if (
          delay === undefined ||
          !running() ||
          outcome.ranTool ||
          outcome.steered
        )
          return finish(capacityResult(outcome.result), attempt.turnId);
        await session.sleep(delay, cancelled.signal);
      }
      execution.recordRetryReport(outcome.result.report);
      try {
        const next = await withSessionLock(session, async () => {
          if (!running()) return;
          const started = await startTurnAttempt(
            session,
            input,
            startedAt,
            listeners,
            execution,
          );
          replayPendingNotifications(session);
          return started;
        });
        if (!next)
          return finish(
            outcome.capacityFailure
              ? capacityResult(outcome.result)
              : outcome.result,
            attempt.turnId,
          );
        attempt = next;
      } catch (error) {
        if (session.stopping) return session.stopping;
        if (queued?.length || session.client.closeError) throw error;
        return finish(capacityResult(outcome.result), attempt.turnId);
      }
    }
  })().catch((error) => execution.fail(error));
  const completion = execution.completion;
  void completion.then(() => {
    clearTimeout(escalation);
    signal?.removeEventListener("abort", abort);
  });
  return {
    threadId: session.threadId,
    turnId: first.turnId,
    completion,
    interrupt,
  };
}

function createExecution(session: CodexSession, options: CodexTurnOptions) {
  const execution = new CodexTurnLifecycle(options, session.threadId);
  session.execution = execution;
  void execution.completion.then(() => {
    if (session.execution !== execution) return;
    session.execution = undefined;
    if (sessions.get(session.threadId) === session)
      scheduleIdleSessionCleanup(session);
  });
  return execution;
}

async function startExecutionTurn(
  session: CodexSession,
  options: CodexTurnOptions,
  signal?: AbortSignal,
) {
  const previous = session.execution;
  if (previous && !previous.lifecycle.outcome && !previous.lifecycle.waiting)
    throw new Error("Codex thread is still completing a turn");
  let execution = previous?.lifecycle.waiting
    ? previous
    : createExecution(session, options);
  try {
    if (options.reasoningEffort !== undefined) {
      session.reasoningEfforts ??= await readCodexReasoningEfforts(
        session.client,
        session.model,
        session.modelProvider,
      );
      assertCodexReasoningEffort(
        options.reasoningEffort,
        session.reasoningEfforts,
      );
    }
    if (execution !== previous) await options.beforeStart?.(session.threadId);
    options.signal?.throwIfAborted();
    if (execution.lifecycle.outcome)
      execution = createExecution(session, options);
    execution.lifecycle.handle({ type: "woke" });
    const handle = await startTurnUnlocked(
      session,
      options.prompt,
      signal,
      options.onStarted,
      options,
      execution,
    );
    return { handle, execution, continued: execution === previous };
  } catch (error) {
    const failure = signal?.aborted ? signal.reason : error;
    if (execution !== previous || !execution.lifecycle.waiting)
      execution.fail(failure, signal?.aborted);
    throw failure;
  }
}

export async function startCodexTurn(
  options: CodexTurnOptions,
  deps: CodexAppServerDependencies = {},
): Promise<CodexTurnHandle> {
  let session: CodexSession | undefined;
  try {
    const created = await createSession(options, deps);
    session = created;
    const initialOptions = options.resumeThreadId
      ? options
      : {
          ...options,
          prompt: withExternalWorkerSessionId(options.prompt, created.threadId),
        };
    return await withSessionLock(
      created,
      async () =>
        (await startExecutionTurn(created, initialOptions, options.signal))
          .handle,
    );
  } catch (error) {
    if (session) disposeSession(session);
    else
      new CodexTurnLifecycle(options, options.resumeThreadId).fail(
        error,
        options.signal?.aborted,
      );
    throw error;
  }
}

type MessageOptions = Omit<CodexTurnOptions, "resumeThreadId"> & {
  threadId: string;
};

async function resumeSession(
  options: MessageOptions,
  deps: CodexAppServerDependencies,
): Promise<CodexSession> {
  const { threadId, signal: caller } = options;
  try {
    const loaded = sessions.get(threadId);
    if (loaded) return loaded;
    return await sessionCreations.getOrCreate(threadId, caller, (signal) =>
      createSession({ ...options, signal, resumeThreadId: threadId }, deps),
    );
  } catch (error) {
    new CodexTurnLifecycle(options, threadId).fail(error, caller?.aborted);
    throw error;
  }
}

export async function sendCodexMessage(
  options: MessageOptions,
  deps: CodexAppServerDependencies = {},
): Promise<CodexMessageReceipt> {
  return sendMessage(
    { ...options, clientUserMessageId: randomUUID() },
    deps,
    true,
  );
}

async function sendMessage(
  options: MessageOptions & { clientUserMessageId: string },
  deps: CodexAppServerDependencies,
  canRetry: boolean,
): Promise<CodexMessageReceipt> {
  const session = await resumeSession(options, deps);
  const { threadId } = session;
  const { signal } = options;
  try {
    for (;;) {
      const action = await withSessionLock(session, async () => {
        signal?.throwIfAborted();
        if (session.stopping || session.activeWaiter?.interrupted)
          throw new Error("Codex turn cancelled");
        if (session.client.closeError) {
          if (canRetry) return undefined;
          throw session.client.closeError;
        }
        if (session.activeWaiter) {
          return {
            steer: session.activeWaiter.steers.send(
              session,
              session.activeWaiter.turnId,
              {
                clientUserMessageId: options.clientUserMessageId,
                input: textInput(options.prompt, options.imagePaths),
              },
            ),
          };
        }
        if (session.idleTimer && !session.execution) {
          clearIdleSessionCleanup(session);
          const env = deps.env ?? process.env;
          const mcp = session.discoverMcp
            ? await discoverServers(deps, env, options.cwd)
            : undefined;
          const config = await readSessionConfig(options, env, mcp);
          signal?.throwIfAborted();
          if (session.stopping) throw new Error("Codex turn cancelled");
          if (!isDeepStrictEqual(sessionConfigs.get(session), config)) {
            disposeSession(session);
            return undefined;
          }
          try {
            await assertCodexSignedIn(session.client);
          } catch (error) {
            disposeSession(session);
            throw error;
          }
          signal?.throwIfAborted();
          if (session.stopping) throw new Error("Codex turn cancelled");
          if (session.client.closeError && canRetry) return undefined;
        }
        if (!session.execution?.lifecycle.waiting)
          updateExternalTraceTask(threadId, options.traceContext);
        const turn = await startExecutionTurn(session, options, signal);
        signal?.throwIfAborted();
        return {
          mode: turn.continued ? ("continued" as const) : ("new_turn" as const),
          lifecycle: turn.execution.lifecycle,
          ...turn.handle,
        };
      });
      if (!action) return sendMessage(options, deps, false);
      if (!("steer" in action)) return action;
      const receipt = await action.steer;
      if (receipt) return receipt;
    }
  } catch (error) {
    if (!session.execution && sessions.get(session.threadId) === session) {
      scheduleIdleSessionCleanup(session);
    }
    throw error;
  }
}

export async function runCodexTurn(
  options: CodexTurnOptions,
  deps: CodexAppServerDependencies = {},
): Promise<SubagentResult> {
  try {
    return await (await startCodexTurn(options, deps)).completion;
  } catch (error) {
    return {
      agentId: options.resumeThreadId
        ? `codex_${options.resumeThreadId}`
        : options.parentAgentId,
      runtimeSessionId: options.resumeThreadId,
      model: options.model,
      report: "",
      success: false,
      error: errorMessage(error),
    };
  }
}

function stopSession(session: CodexSession): Promise<void> {
  session.stopping ??= Promise.resolve().then(async () => {
    const execution = session.execution;
    try {
      await session.client.stop();
      if (session.activeWaiter?.steers.unconfirmed)
        execution?.fail(
          "Codex turn cancelled before steer delivery was confirmed",
          true,
        );
      else execution?.stop();
    } catch (error) {
      execution?.fail(error);
      throw error;
    } finally {
      session.client.dispose();
      failSession(
        session,
        session.client.closeError ?? new Error("Codex turn cancelled"),
      );
    }
  });
  return session.stopping;
}

export async function stopCodexSession(threadId: string): Promise<boolean> {
  const session = sessions.get(threadId);
  if (!session) return false;
  await stopSession(session);
  return true;
}

export function hasActiveCodexTurn(threadId: string): boolean {
  const active = sessions.get(threadId);
  return Boolean(active?.activeTurnId || active?.execution?.lifecycle.waiting);
}

export function __resetCodexSessionsForTests(): void {
  for (const session of sessions.values()) {
    session.execution?.stop();
    session.client.dispose();
  }
  sessions.clear();
  sessionCreations.clear();
}
