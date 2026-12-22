import { setTimeout as sleep } from "node:timers/promises";
import type { SubagentResult } from "@/agent/subagents";
import type { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import { getBlockedCommands } from "@/permissions/org-command-policy";
import { withNativeCliPath } from "@/utils/native-cli-env";
import { discoverBrowserBridgeConfig } from "./browser-bridge-config";
import { codexMcpConfigArgs, discoverMcpServers } from "./cloud-tools-config";
import { CodexAppServerClient } from "./codex-app-server-client";
import {
  asRecord,
  CAPACITY_RETRY_DELAYS_MS,
  capacityResult,
  codexReasoningText,
  describeCodexToolItem,
  describeCodexToolResult,
  errorMessage,
  isCapacityError,
  readString,
  TOOL_ITEM_TYPES,
  textInput,
  turnFailureCode,
  turnFailureMessage,
  turnReport,
} from "./codex-app-server-payloads";
import type { JsonRpcMessage } from "./codex-app-server-requests";
import {
  type CodexTransportFactory,
  spawnCodexTransport,
} from "./codex-app-server-transport";
import { codexCatalogFallback } from "./codex-catalog-recovery";
import {
  assertCodexReasoningEffort,
  isKnownCodexReasoningEffort,
  readCodexModelCatalog,
  readCodexReasoningEfforts,
} from "./codex-model-catalog";
import { SessionCreations } from "./codex-session-creation";
import {
  waitForRejectedCodexSteer,
  withCodexSteerReceipt,
  withSessionLock,
} from "./codex-steer-receipt";
import {
  CodexTurnLifecycle,
  type CodexTurnLifecycleOptions,
} from "./codex-turn-lifecycle";
import {
  prepareCodexPolicyHome,
  withCommandPolicyNotice,
} from "./external-command-policy";
import { traceCodexLaunch } from "./external-llm-trace-launch";
import { updateExternalTraceTask } from "./external-llm-trace-session";
import {
  type ExternalTextListener,
  type ExternalToolCallListener,
  type ExternalWorkerListeners,
  emitProgress,
} from "./external-tool-call";
import { withExternalWorkerSessionId } from "./external-worker-session-prompt";

interface TurnOutcome {
  result: SubagentResult;
  capacityFailure: boolean;
  ranTool: boolean;
  steered: boolean;
}
interface TurnWaiter {
  turnId: string;
  execution: CodexTurnLifecycle;
  resolve: (value: TurnOutcome) => void;
  startedAt: number;
  model?: string;
  latestAgentMessage?: string;
  onToolCall?: ExternalToolCallListener;
  seenToolCallIds: Set<string>;
  onText?: ExternalTextListener;
  onToolResult?: ExternalWorkerListeners["onToolResult"];
  onReasoning?: ExternalWorkerListeners["onReasoning"];
  reportedText: ReportedText;
  textFromEarlierAttempts: ReadonlySet<string>;
  ranTool: boolean;
  steered: boolean;
  errors: Array<Record<string, unknown>>;
}

interface ReportedText {
  itemIds: Set<string>;
  texts: Set<string>;
}

interface CodexSession {
  browserConfig?: string;
  threadId: string;
  client: CodexAppServerClient;
  cwd: string;
  parentAgentId: string;
  model?: string;
  modelProvider?: string;
  reasoningEfforts?: Awaited<ReturnType<typeof readCodexReasoningEfforts>>;
  execution?: CodexTurnLifecycle;
  stopRequested?: boolean;
  finishedTurns: Set<string>;
  activeTurnId?: string;
  activeWaiter?: TurnWaiter;
  startLock: Promise<void>;
  pendingNotifications: JsonRpcMessage[];
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTimeoutMs: number;
  sleep: (ms: number) => Promise<unknown>;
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
  createTrace?: typeof import("./external-llm-trace-session").createTraceSession;
  env?: NodeJS.ProcessEnv;
  idleTimeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

const sessions = new Map<string, CodexSession>();
const sessionCreations = new SessionCreations<CodexSession>();
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

export { listCodexModels } from "./codex-model-catalog";

function failSession(session: CodexSession, error: Error): void {
  clearIdleSessionCleanup(session);
  if (sessions.get(session.threadId) === session)
    sessions.delete(session.threadId);
  const waiter = session.activeWaiter;
  session.activeTurnId = undefined;
  session.activeWaiter = undefined;
  if (session.stopRequested) session.execution?.stop();
  if (!waiter) {
    if (session.execution?.lifecycle.waiting) session.execution.fail(error);
    return;
  }
  waiter.resolve({
    result: {
      agentId: `codex_${session.threadId}`,
      runtimeSessionId: session.threadId,
      model: waiter.model,
      report: waiter.latestAgentMessage ?? "",
      success: false,
      error: error.message,
      durationMs: Date.now() - waiter.startedAt,
    },
    capacityFailure: false,
    ranTool: waiter.ranTool,
    steered: waiter.steered,
  });
}

function recordToolItem(waiter: TurnWaiter, item: Record<string, unknown>) {
  if (typeof item.type === "string" && TOOL_ITEM_TYPES.has(item.type)) {
    waiter.ranTool = true;
  }
  if (!waiter.onToolCall) return;
  const call = describeCodexToolItem(item);
  if (!call || waiter.seenToolCallIds.has(call.id)) return;
  waiter.seenToolCallIds.add(call.id);
  try {
    waiter.onToolCall(call);
  } catch {}
}

function recordTextItem(waiter: TurnWaiter, item: Record<string, unknown>) {
  const id = readString(item, "id");
  const { reportedText } = waiter;
  if (
    !waiter.onText ||
    typeof item.text !== "string" ||
    !item.text.trim() ||
    (id && reportedText.itemIds.has(id)) ||
    waiter.textFromEarlierAttempts.has(item.text.trim())
  )
    return;
  if (id) reportedText.itemIds.add(id);
  reportedText.texts.add(item.text.trim());
  try {
    waiter.onText(item.text);
  } catch {}
}

function recordItem(
  session: CodexSession,
  params: Record<string, unknown>,
  completed: boolean,
): boolean {
  const turnId = readString(params, "turnId");
  if (turnId !== session.activeTurnId || !session.activeWaiter) return false;
  const item = asRecord(params.item);
  if (!item) return true;
  const waiter = session.activeWaiter;
  if (
    TOOL_ITEM_TYPES.has(String(item.type)) ||
    item.type === "collabAgentToolCall" ||
    codexReasoningText(item) ||
    (item.type === "agentMessage" && readString(item, "text")?.trim())
  )
    waiter.execution.modelOutput();
  if (completed) waiter.execution.recordJobStates(item);
  recordToolItem(waiter, item);
  if (
    completed &&
    item.type === "agentMessage" &&
    typeof item.text === "string"
  ) {
    session.activeWaiter.latestAgentMessage = item.text;
    recordTextItem(session.activeWaiter, item);
  }
  if (completed) {
    const result = describeCodexToolResult(item);
    if (result) emitProgress(session.activeWaiter.onToolResult, result);
    const reasoning = codexReasoningText(item);
    if (reasoning) emitProgress(session.activeWaiter.onReasoning, reasoning);
  }
  return true;
}

function settleTurn(
  session: CodexSession,
  params: Record<string, unknown>,
): boolean {
  const turn = asRecord(params.turn);
  const turnId = readString(turn, "id");
  if (!turnId || turnId !== session.activeTurnId || !session.activeWaiter) {
    return false;
  }
  const waiter = session.activeWaiter;
  session.activeTurnId = undefined;
  session.activeWaiter = undefined;
  const status = readString(turn, "status");
  const completed = status === "completed";
  session.finishedTurns.add(turnId);
  const report = turnReport(params) || waiter.latestAgentMessage || "";
  if (report.trim()) waiter.execution.modelOutput();
  const turnError = asRecord(turn?.error);
  const failure = turnFailureMessage(turnError, waiter.errors);
  waiter.resolve({
    result: {
      agentId: `codex_${session.threadId}`,
      runtimeSessionId: session.threadId,
      model: waiter.model,
      report,
      success: completed,
      ...(completed
        ? {}
        : {
            error: failure ?? `Codex turn ${status ?? "failed"}`,
            errorCode: turnFailureCode(turnError, waiter.errors),
          }),
      durationMs: Date.now() - waiter.startedAt,
    },
    capacityFailure:
      !completed &&
      [turnError, ...waiter.errors].some(
        (error) => error !== undefined && isCapacityError(error),
      ),
    ranTool: waiter.ranTool,
    steered: waiter.steered,
  });
  return true;
}

function recordError(
  session: CodexSession,
  params: Record<string, unknown>,
): boolean {
  const turnId = readString(params, "turnId");
  if (!turnId || turnId !== session.activeTurnId || !session.activeWaiter)
    return false;
  const error = asRecord(params.error);
  if (params.willRetry === false)
    return settleTurn(session, {
      turn: { id: turnId, status: "failed", error },
    });
  if (error && params.willRetry !== true)
    session.activeWaiter.errors.push(error);
  return true;
}

function handleNotification(
  session: CodexSession,
  message: JsonRpcMessage,
): boolean {
  if (!message.params) return true;
  const params = message.params;
  const threadId = readString(params, "threadId");
  if (threadId && threadId !== session.threadId) return true;
  const turnId =
    readString(params, "turnId") ?? readString(asRecord(params.turn), "id");
  if (turnId && session.finishedTurns.has(turnId)) return true;
  if (
    message.method === "item/agentMessage/delta" ||
    message.method === "item/reasoning/summaryTextDelta" ||
    message.method === "item/reasoning/textDelta"
  ) {
    if (!turnId || turnId !== session.activeTurnId) return false;
    if (readString(params, "delta")?.trim())
      session.activeWaiter?.execution.modelOutput();
    return true;
  }
  if (message.method === "item/started") {
    return recordItem(session, message.params, false);
  }
  if (message.method === "item/completed") {
    return recordItem(session, message.params, true);
  }
  if (message.method === "turn/completed") {
    return settleTurn(session, message.params);
  }
  if (message.method === "error") {
    return recordError(session, message.params);
  }
  return true;
}

function replayPendingNotifications(session: CodexSession): void {
  const pending = session.pendingNotifications;
  session.pendingNotifications = [];
  for (const message of pending) {
    if (!handleNotification(session, message)) {
      session.pendingNotifications.push(message);
    }
  }
  if (session.activeWaiter && session.client.closeError)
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

export const CODEX_NOT_SIGNED_IN_ERROR =
  "Codex is not signed in. Run `codex login` on this computer.";

async function assertCodexSignedIn(client: CodexAppServerClient) {
  const result = await client.requestOptional("account/read", {
    refreshToken: false,
  });
  if (result?.account == null && result?.requiresOpenaiAuth === true)
    throw new Error(CODEX_NOT_SIGNED_IN_ERROR);
  return result;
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
  const pendingNotifications: JsonRpcMessage[] = [];
  let client: CodexAppServerClient | undefined;
  let trace: Awaited<ReturnType<typeof traceCodexLaunch>>;
  const closeTrace = () => {
    void trace?.close().catch(() => undefined);
    trace = undefined;
  };
  const spawn = deps.createTransport ?? spawnCodexTransport;
  let mcpConfigArgs: string[] = [];
  let browserConfig: string | undefined;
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
        if (!session) pendingNotifications.push(message);
        else if (!handleNotification(session, message))
          session.pendingNotifications.push(message);
      },
      (error) => {
        if (client === owner) closeTrace();
        if (session?.client === owner) failSession(session, error);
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
    if (!deps.createTransport) {
      const servers = await discoverMcpServers(env);
      browserConfig = JSON.stringify(servers.browser);
      const { ELECTRON_RUN_AS_NODE: _, ...browserEnv } =
        servers.browser?.env ?? {};
      Object.assign(env, browserEnv);
      mcpConfigArgs = await codexMcpConfigArgs(servers, env, cwd);
    }
    client = await makeClient(mcpConfigArgs);
    await client.initialize();
    signal?.throwIfAborted();
    const launched = await traceCodexLaunch(
      deps.createTransport && !deps.createTrace
        ? undefined
        : options.traceContext,
      env,
      client,
      assertCodexSignedIn(client),
      resumeThreadId,
      deps.createTrace,
    );
    if (launched) {
      client.dispose();
      trace = launched;
      if (signal?.aborted) {
        closeTrace();
        return client;
      }
      client = await makeClient([...mcpConfigArgs, ...launched.args]);
      await client.initialize();
    }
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
    if (
      reasoningEffort !== undefined &&
      !isKnownCodexReasoningEffort(reasoningEffort)
    )
      assertCodexReasoningEffort(
        reasoningEffort,
        await readCodexReasoningEfforts(client, options.model),
      );
    const params = {
      model: options.model,
      config:
        reasoningEffort === undefined
          ? undefined
          : { model_reasoning_effort: reasoningEffort },
      developerInstructions:
        withCommandPolicyNotice(options.mcpReminder) || undefined,
      ...(resumeThreadId
        ? { threadId: resumeThreadId }
        : {
            cwd,
            approvalPolicy: "never",
            sandbox: "danger-full-access",
          }),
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
      pendingNotifications.length = 0;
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
    trace?.setSessionId(threadId);
    if (threadName && !resumeThreadId)
      void client.requestOptional("thread/name/set", {
        threadId,
        name: threadName,
      });
    session = {
      browserConfig,
      threadId,
      client,
      cwd: readString(thread, "cwd") ?? cwd,
      parentAgentId: options.parentAgentId,
      model,
      modelProvider,
      reasoningEfforts,
      startLock: Promise.resolve(),
      pendingNotifications,
      finishedTurns: new Set(),
      idleTimeoutMs: deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      sleep: deps.sleep ?? sleep,
    };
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
>;

type TurnListeners = TurnListenerOptions & {
  reportedText: ReportedText;
};

async function startTurnAttempt(
  session: CodexSession,
  prompt: string,
  startedAt: number,
  listeners: TurnListeners,
  execution: CodexTurnLifecycle,
): Promise<TurnAttempt> {
  if (session.activeTurnId) {
    throw new Error("Codex thread already has an active turn");
  }
  clearIdleSessionCleanup(session);
  const response = await session.client.request("turn/start", {
    threadId: session.threadId,
    input: textInput(prompt, listeners.imagePaths),
    effort: listeners.reasoningEffort,
    cwd: session.cwd,
    approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" },
  });
  const turn = asRecord(response.turn);
  const turnId = readString(turn, "id");
  if (!turnId) throw new Error("Codex app-server returned no native turn ID");
  const outcome = new Promise<TurnOutcome>((resolve) => {
    session.activeTurnId = turnId;
    session.activeWaiter = {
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
      steered: false,
      errors: [],
    };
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
  const first = await startTurnAttempt(
    session,
    prompt,
    startedAt,
    listeners,
    execution,
  ).finally(() => signal?.removeEventListener("abort", abortStartup));
  signal?.throwIfAborted();
  let lastTurnId = first.turnId;
  let interrupted = false;
  onStarted?.(session.threadId, first.turnId);
  replayPendingNotifications(session);
  const interrupt = async () => {
    interrupted = true;
    if (execution.lifecycle.waiting) {
      execution.stop();
      return;
    }
    if (session.execution !== execution || execution.lifecycle.outcome) return;
    await session.client.request("turn/interrupt", {
      threadId: session.threadId,
      turnId: session.activeTurnId ?? lastTurnId,
    });
  };
  const abort = () => void interrupt().catch(() => undefined);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const finish = (result: SubagentResult, turnId: string) => {
    execution.finish(result, turnId, interrupted || signal?.aborted);
    return execution.completion;
  };
  void (async () => {
    let attempt = first;
    for (let retry = 0; ; retry++) {
      const outcome = await attempt.outcome;
      if (!outcome.capacityFailure)
        return finish(outcome.result, attempt.turnId);
      const delay = CAPACITY_RETRY_DELAYS_MS[retry];
      const canRetry = () =>
        !interrupted &&
        !execution.lifecycle.outcome &&
        !signal?.aborted &&
        !outcome.ranTool &&
        !outcome.steered;
      if (delay === undefined || !canRetry()) {
        return finish(capacityResult(outcome.result), attempt.turnId);
      }
      execution.recordRetryReport(outcome.result.report);
      await session.sleep(delay);
      if (!canRetry())
        return finish(capacityResult(outcome.result), attempt.turnId);
      try {
        attempt = await withSessionLock(session, async () => {
          if (!canRetry()) return attempt;
          const next = await startTurnAttempt(
            session,
            prompt,
            startedAt,
            listeners,
            execution,
          );
          lastTurnId = next.turnId;
          replayPendingNotifications(session);
          return next;
        });
      } catch {
        return finish(capacityResult(outcome.result), attempt.turnId);
      }
      if (interrupted || signal?.aborted) abort();
    }
  })().catch((error) => execution.fail(error));
  const completion = execution.completion;
  void completion.then(() => signal?.removeEventListener("abort", abort));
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
  const loaded = sessions.get(threadId);
  if (loaded) {
    clearIdleSessionCleanup(loaded);
    if (loaded.execution || !loaded.browserConfig) return loaded;
    const config = await discoverBrowserBridgeConfig(deps.env);
    if (sessions.get(threadId) !== loaded) return resumeSession(options, deps);
    if (loaded.execution || loaded.browserConfig === JSON.stringify(config))
      return loaded;
    disposeSession(loaded);
  }
  try {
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
  return sendMessage(options, deps, true);
}

async function sendMessage(
  options: MessageOptions,
  deps: CodexAppServerDependencies,
  canRetry: boolean,
): Promise<CodexMessageReceipt> {
  const session = await resumeSession(options, deps);
  const { threadId } = session;
  const { signal } = options;
  try {
    const receipt = await withCodexSteerReceipt<
      CodexMessageReceipt | undefined
    >((delivery) => {
      const initialTurnId = session.activeTurnId;
      const queuedReceipt = (turnId: string): CodexMessageReceipt => ({
        mode: "steered",
        threadId,
        turnId,
        queued: true,
      });
      if (initialTurnId) delivery.startWaiting(queuedReceipt(initialTurnId));
      return withSessionLock(session, async () => {
        signal?.throwIfAborted();
        if (canRetry && !delivery.queued && session.client.closeError)
          return undefined;
        const activeTurnId = session.activeTurnId;
        if (delivery.queued && activeTurnId !== initialTurnId)
          throw new Error("Turn ended before queued message could steer it");
        if (activeTurnId) {
          delivery.startWaiting(queuedReceipt(activeTurnId));
          try {
            await session.client.request("turn/steer", {
              threadId,
              expectedTurnId: activeTurnId,
              input: textInput(options.prompt, options.imagePaths),
            });
            if (session.activeWaiter?.turnId === activeTurnId) {
              session.activeWaiter.steered = true;
            }
            return { mode: "steered", threadId, turnId: activeTurnId };
          } catch (error) {
            if (delivery.queued) throw error;
            delivery.stopWaiting();
            await waitForRejectedCodexSteer(session, activeTurnId, error);
          }
        }
        delivery.stopWaiting();
        signal?.throwIfAborted();
        if (!session.execution?.lifecycle.waiting)
          updateExternalTraceTask(threadId, options.traceContext);
        const turn = await startExecutionTurn(session, options, signal);
        signal?.throwIfAborted();
        return {
          mode: turn.continued ? "continued" : "new_turn",
          lifecycle: turn.execution.lifecycle,
          ...turn.handle,
        };
      });
    });
    return receipt ?? sendMessage(options, deps, false);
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
export async function stopCodexSession(threadId: string): Promise<boolean> {
  const session = sessions.get(threadId);
  if (!session) return false;
  session.stopRequested = true;
  try {
    await session.client.stop();
  } finally {
    session.stopRequested = false;
  }
  if (sessions.get(threadId) === session) sessions.delete(threadId);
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
