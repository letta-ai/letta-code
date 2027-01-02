import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { SubagentResult } from "@/agent/subagents";
import {
  SUBAGENT_WAIT_TIMEOUT_MS,
  type SubagentBackgroundJob,
  SubagentLifecycle,
  type SubagentOutcome,
} from "@/agent/subagents/lifecycle";
import {
  type RunningSubagentProcess,
  spawnManagedWorkloadProcess,
} from "@/agent/subagents/subagent-process";
import {
  confirmProcessExit,
  STDOUT_EXIT_GRACE_MS,
} from "@/utils/confirm-process-exit";
import { debugLog } from "@/utils/debug";
import type { Base64ImageContentPart } from "@/utils/message-image-normalization";
import { withNativeCliPath } from "@/utils/native-cli-env";
import { stageClaudeRepositorySkills } from "./claude-repository-skills";
import {
  buildClaudeStreamArgs,
  claudePermissionMode,
  supportsThinkingSummaries,
  thinkingDisabled,
} from "./claude-stream-config";
import { writeInput, writeRaw } from "./claude-stream-input";
import type {
  ClaudeMessageReceipt,
  ClaudeSessionDependencies,
  ClaudeSessionTransport,
  ClaudeTurnOptions,
  ClaudeSession as StreamSession,
} from "./claude-stream-session-types";
import { isToolUse, reportText } from "./claude-stream-text";
import { discoverMcpServers, nativeMcpServers } from "./cloud-tools-config";
import { resolveBlockedExecutableMap } from "./external-command-policy";
import { traceClaudeLaunch } from "./external-llm-trace-launch";
import { claudeTotalTokens } from "./external-token-usage";
import {
  emitProgress,
  formatExternalToolCallArgs,
  modelOutputListeners,
  toolOutputText,
} from "./external-tool-call";
import { externalWorkerSessionReminder } from "./external-worker-session-prompt";

export type {
  ClaudeMessageReceipt,
  ClaudeSessionDependencies,
  ClaudeSessionTransport,
  ClaudeTurnOptions,
} from "./claude-stream-session-types";

type ClaudeSession = StreamSession & {
  mode: ReturnType<typeof claudePermissionMode>;
  afterWrite?: Array<() => void>;
};

const sessions = new Map<string, ClaudeSession>();
const pendingStarts = new Map<
  string,
  { starting: Promise<ClaudeSession>; controller: AbortController }
>();
export const BACKGROUND_TASK_WAIT_CAP_MS = SUBAGENT_WAIT_TIMEOUT_MS;
export const SETTLED_EXIT_GRACE_MS = 10_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { buildClaudeStreamArgs } from "./claude-stream-config";

function createTransport(options: {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<RunningSubagentProcess> {
  return spawnManagedWorkloadProcess("claude", options.args, options);
}

function successResult(session: ClaudeSession): SubagentResult {
  return {
    agentId: `claude_${session.sessionId}`,
    runtimeSessionId: session.sessionId,
    model: session.model,
    report: session.lifecycle.assembledReport(),
    success: true,
    durationMs: Date.now() - session.startedAt,
  };
}

function failResult(session: ClaudeSession, error: unknown): SubagentResult {
  return {
    agentId: `claude_${session.sessionId}`,
    runtimeSessionId: session.sessionId,
    model: session.model,
    report: session.lifecycle.assembledReport(),
    success: false,
    error: errorMessage(error),
    durationMs: Date.now() - session.startedAt,
  };
}

function markTurnStarted(session: ClaudeSession): void {
  session.idleOnBackgroundTasks = false;
  session.lifecycle.handle({ type: "woke" });
}

function settle(session: ClaudeSession, result: SubagentResult): void {
  if (session.settled) return;
  session.settled = true;
  session.idleOnBackgroundTasks = false;
  session.resolve({ ...result, totalTokens: session.totalTokens });
}

function acknowledgeInput(session: ClaudeSession, uuid: unknown): void {
  if (typeof uuid !== "string" || !session.latestInputUuid) return;
  if (session.afterWrite) {
    session.afterWrite.push(() => acknowledgeInput(session, uuid));
    return;
  }
  if (!session.unacknowledgedInputs.delete(uuid)) return;
  session.acknowledgesInputs = true;
  if (uuid === session.latestInputUuid) session.unacknowledgedInputs.clear();
}

function isStaleResult(session: ClaudeSession): boolean {
  return session.acknowledgesInputs && session.unacknowledgedInputs.size > 0;
}

function closeInput(session: ClaudeSession): void {
  if (
    !session.transport.process.stdin.destroyed &&
    !session.transport.process.stdin.writableEnded
  ) {
    session.transport.process.stdin.end();
  }
}

async function withWriteLock<T>(
  session: ClaudeSession,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = session.writeLock;
  let release!: () => void;
  session.writeLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function streamParent(value: Record<string, unknown>) {
  return typeof value.parent_tool_use_id === "string"
    ? value.parent_tool_use_id
    : "";
}

function handleStreamEvent(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  const event = readRecord(value.event);
  if (!event) return;
  const parent = streamParent(value);
  if (event.type === "message_start") {
    markTurnStarted(session);
    session.streams.delete(parent);
    const message = readRecord(event.message);
    if (typeof message?.id === "string" && message.model !== "<synthetic>")
      session.streams.set(parent, { id: message.id, blocks: new Map() });
    return;
  }
  const stream = session.streams.get(parent);
  if (event.type === "message_delta" && stream)
    stream.stop_reason ??= readRecord(event.delta)?.stop_reason;
  if (event.type === "message_stop") {
    session.streams.delete(parent);
    if (!stream) return;
    for (const block of stream.blocks.values())
      if (block.complete) reportText(session, stream, block.type, block.text);
    for (const text of stream.deferredText ?? [])
      reportText(session, stream, "text", text);
    return;
  }
  const { index } = event;
  if (event.type === "content_block_stop") {
    const block = typeof index === "number" && stream?.blocks.get(index);
    if (block) block.complete = true;
    return;
  }
  const start = event.type === "content_block_start";
  const part = start
    ? readRecord(event.content_block)
    : readRecord(event.delta);
  if (!part) return;
  if (isToolUse(part.type)) {
    if (stream) stream.stop_reason ??= "tool_use";
    if (typeof part.id === "string" && typeof part.name === "string")
      session.lifecycle.handle({ type: "model_output" });
    return;
  }
  const type =
    part.type === "thinking" || part.type === "thinking_delta"
      ? "thinking"
      : part.type === "text" || part.type === "text_delta"
        ? "text"
        : undefined;
  if (!type) return;
  const text = typeof part[type] === "string" ? part[type] : "";
  if (text) session.lifecycle.handle({ type: "model_output" });
  if (!stream || typeof index !== "number") return;
  if (start) stream.blocks.set(index, { type, text, complete: false });
  else {
    const block = stream.blocks.get(index);
    if (block?.type === type && !block.complete) block.text += text;
  }
}

function handleAssistant(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  const message = readRecord(value.message);
  if (!message || !Array.isArray(message.content)) return;
  const content = message.content;
  const current = session.streams.get(streamParent(value));
  const stream = current?.id === message.id ? current : undefined;
  const stopReason = content.some((block) => isToolUse(readRecord(block)?.type))
    ? "tool_use"
    : (message.stop_reason ?? stream?.stop_reason);
  if (stream) stream.stop_reason = stopReason;
  const source = { id: message.id, stop_reason: stopReason };
  for (const entry of content) {
    const block = readRecord(entry);
    if (!block) continue;
    if (block.type === "text" && stream && stopReason == null) {
      if (typeof block.text === "string") {
        stream.deferredText ??= new Set();
        stream.deferredText.add(block.text);
      }
      continue;
    }
    if (block.type === "text" || block.type === "thinking") {
      reportText(session, source, block.type, block[block.type]);
      continue;
    }
    if (typeof block.type === "string" && block.type.endsWith("_tool_result")) {
      handleToolResult(session, block);
      continue;
    }
    if (
      !isToolUse(block.type) ||
      typeof block.id !== "string" ||
      typeof block.name !== "string" ||
      session.seenToolCallIds.has(block.id)
    )
      continue;
    session.seenToolCallIds.add(block.id);
    session.toolNames.set(block.id, block.name);
    emitProgress(session.onToolCall, {
      id: block.id,
      name: block.name,
      args: formatExternalToolCallArgs(block.input),
      input: block.input,
    });
  }
}

function handleToolResults(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  const content = readRecord(value.message)?.content;
  if (!Array.isArray(content)) return;
  for (const entry of content) {
    const block = readRecord(entry);
    if (block?.type === "tool_result") handleToolResult(session, block);
  }
}

function handleToolResult(
  session: ClaudeSession,
  block: Record<string, unknown>,
) {
  const id = block.tool_use_id;
  if (typeof id !== "string") return;
  const name = session.toolNames.get(id);
  if (!session.toolNames.delete(id)) return;
  const contentType = readRecord(block.content)?.type;
  emitProgress(session.onToolResult, {
    id,
    name,
    isError:
      block.is_error === true ||
      (typeof contentType === "string" && contentType.endsWith("_error")),
    output: toolOutputText(block.content),
  });
}

function settleOutcome(session: ClaudeSession, outcome: SubagentOutcome): void {
  if (!outcome.exited) closeInput(session);
  settle(
    session,
    outcome.status === "completed" || outcome.status === "timed_out"
      ? successResult(session)
      : failResult(session, outcome.error ?? "Claude Code failed"),
  );
}

function backgroundJob(task: unknown): SubagentBackgroundJob {
  const record = readRecord(task);
  const text = (key: string) =>
    typeof record?.[key] === "string" && record[key].trim()
      ? record[key]
      : undefined;
  return {
    id: text("task_id") ?? "background",
    label: text("description") ?? text("task_type") ?? "background task",
  };
}

function handleBackgroundTasksChanged(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  if (Array.isArray(value.tasks))
    session.lifecycle.handle({
      type: "background_changed",
      jobs: value.tasks.map(backgroundJob),
    });
}

function finishResult(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  if (session.settled) return;
  const isError =
    value.is_error === true ||
    (typeof value.subtype === "string" && value.subtype.startsWith("error_"));
  const text =
    (typeof value.result === "string" && value.result) ||
    (isError &&
      Array.isArray(value.errors) &&
      value.errors.filter((e) => typeof e === "string").join("\n")) ||
    "";
  session.lifecycle.handle({
    type: "turn_ended",
    text: session.scrubText?.(text) ?? text,
    turnId: typeof value.uuid === "string" ? value.uuid : undefined,
    isError,
  });
  if (!session.lifecycle.waiting) return;
  session.idleOnBackgroundTasks = true;
}

function handleResult(
  session: ClaudeSession,
  value: Record<string, unknown>,
): void {
  if (session.stopRequested || session.abortController.signal.aborted) return;
  if (session.afterWrite) {
    session.afterWrite.push(() => handleResult(session, value));
    return;
  }
  const tokens = claudeTotalTokens(value.usage);
  if (tokens !== undefined)
    session.totalTokens = (session.totalTokens ?? 0) + tokens;
  if (isStaleResult(session)) return;
  if (!session.acknowledgesInputs && session.pendingSteers > 0) {
    session.pendingSteers--;
    return;
  }
  session.pendingSteers = 0;
  session.unacknowledgedInputs.clear();
  session.streams.clear();
  finishResult(session, value);
}

async function launchSession(
  options: ClaudeTurnOptions & { sessionId: string },
  deps: ClaudeSessionDependencies,
): Promise<ClaudeSession> {
  const { sessionId } = options;
  const lifecycle =
    options.lifecycle ??
    new SubagentLifecycle({
      taskId: sessionId,
      description: options.sessionName ?? "Claude Code",
      openStatusWriter: options.openStatusWriter,
      waitTimeoutMs: deps.backgroundTaskWaitCapMs,
    });
  const mode = claudePermissionMode();
  const env = withNativeCliPath({
    ...(deps.env ?? process.env),
    AGENT_ID: options.parentAgentId,
    LETTA_AGENT_ID: options.parentAgentId,
    LETTA_SESSION_ID: sessionId,
    ...(mode === "bypassPermissions" && { IS_SANDBOX: "1" }),
  });
  if (options.reasoningEffort !== undefined)
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
  if (thinkingDisabled(options.reasoningEffort)) env.MAX_THINKING_TOKENS = "0";
  const abortController = new AbortController();
  const abortFromUpstream = () =>
    abortController.abort(
      options.signal?.reason ?? "Claude Code turn cancelled",
    );
  options.signal?.addEventListener("abort", abortFromUpstream, { once: true });
  if (options.signal?.aborted) abortFromUpstream();
  const removeUpstreamAbort = () =>
    options.signal?.removeEventListener("abort", abortFromUpstream);
  let trace: Awaited<ReturnType<typeof traceClaudeLaunch>>;
  let skills:
    | Awaited<ReturnType<typeof stageClaudeRepositorySkills>>
    | undefined;
  let transport: ClaudeSessionTransport;
  try {
    if (!deps.createTransport)
      trace = await traceClaudeLaunch(options.traceContext, env, sessionId);
    skills = await stageClaudeRepositorySkills(options.skillRoots ?? []);
    const [resolvedExecutables, servers, thinkingSummaries] = await Promise.all(
      [
        resolveBlockedExecutableMap(env, options.cwd),
        deps.createTransport ? undefined : discoverMcpServers(env),
        deps.createTransport
          ? false
          : supportsThinkingSummaries(
              options.cwd,
              env,
              abortController.signal,
              options.model,
            ),
      ],
    );
    abortController.signal.throwIfAborted();
    transport = await (deps.createTransport ?? createTransport)({
      args: buildClaudeStreamArgs({
        mode,
        thinkingSummaries,
        mcpServers: servers && nativeMcpServers(servers, "claude-code"),
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        mcpReminder: options.resumeSessionId
          ? options.mcpReminder
          : [options.mcpReminder, externalWorkerSessionReminder(sessionId)]
              .filter(Boolean)
              .join("\n\n"),
        resumeSessionId: options.resumeSessionId,
        sessionId,
        sessionName: options.sessionName,
        skillDirectories: skills.directories,
        resolvedExecutables,
      }),
      cwd: options.cwd,
      env,
      signal: abortController.signal,
    });
  } catch (error) {
    void trace?.close();
    await skills?.cleanup().catch(() => undefined);
    removeUpstreamAbort();
    lifecycle.handle({ type: "error", error: errorMessage(error) });
    throw new Error(`Failed to start Claude Code: ${errorMessage(error)}`);
  }
  let resolve!: (result: SubagentResult) => void;
  const completion = new Promise<SubagentResult>((done) => {
    resolve = done;
  });
  let resolveExit!: () => void;
  const exit = new Promise<void>((done) => {
    resolveExit = done;
  });
  const modelOutput = () => lifecycle.handle({ type: "model_output" });
  const session: ClaudeSession = {
    mode,
    sessionId,
    transport,
    model: options.model,
    startedAt: Date.now(),
    stderr: "",
    lifecycle,
    scrubText: options.scrubText,
    stopRequested: false,
    protocolError: undefined,
    settled: false,
    exited: false,
    exit,
    latestInputUuid: undefined,
    unacknowledgedInputs: new Set(),
    acknowledgesInputs: false,
    pendingSteers: 0,
    queuedSteer: false,
    interruptible: false,
    awaitingReplacementStart: false,
    suppressedResult: undefined,
    resultCount: 0,
    idleOnBackgroundTasks: false,
    controlResponseTimeoutMs: 0,
    turnWaiters: new Set(),
    writeLock: Promise.resolve(),
    completion,
    resolve,
    pendingControls: new Map(),
    abortController,
    removeUpstreamAbort,
    ...modelOutputListeners(options, modelOutput),
    seenToolCallIds: new Set(),
    seenTextBlocks: new Set(),
    streams: new Map(),
    toolNames: new Map(),
  };
  sessions.set(sessionId, session);
  const failInput = (error: unknown) => {
    if (
      session.settled ||
      session.stopRequested ||
      abortController.signal.aborted
    )
      return;
    lifecycle.handle({ type: "error", error: errorMessage(error) });
    abortController.abort(error);
  };
  transport.process.stdin.on("error", failInput);
  lifecycle.onTerminal((outcome) => settleOutcome(session, outcome));
  transport.process.stderr.setEncoding("utf8");
  transport.process.stderr.on("data", (chunk: string) => {
    session.stderr += chunk;
    if (session.stderr.length > 16_384) {
      const line = session.stderr.indexOf("\n", session.stderr.length - 16_384);
      session.stderr = line < 0 ? "" : session.stderr.slice(line + 1);
    }
  });
  const startup = setTimeout(
    () => failInput(new Error("Claude Code initialization timed out")),
    300_000,
  );
  startup.unref();
  const stdout = createInterface({ input: transport.process.stdout });
  stdout.on("line", (line) => {
    if (
      session.settled ||
      session.stopRequested ||
      abortController.signal.aborted ||
      !line.trim()
    )
      return;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (
        value.type === "assistant" ||
        value.type === "stream_event" ||
        value.type === "result" ||
        (value.type === "system" && value.subtype === "init")
      )
        clearTimeout(startup);
      if (value.type === "user" && value.isReplay === true) {
        acknowledgeInput(session, value.uuid);
      } else if (value.type === "user") {
        handleToolResults(session, value);
      } else if (
        value.type === "command_lifecycle" &&
        (value.state === "started" || value.state === "completed")
      ) {
        acknowledgeInput(session, value.command_uuid);
      } else if (value.type === "result") {
        handleResult(session, value);
      } else if (value.type === "system") {
        if (value.subtype === "background_tasks_changed")
          handleBackgroundTasksChanged(session, value);
        else if (value.subtype === "init") {
          if (typeof value.model === "string" && value.model)
            session.model = value.model;
          if (Array.isArray(value.mcp_servers)) {
            const failed = value.mcp_servers.filter(
              (server) => readRecord(server)?.status === "failed",
            );
            if (failed.length)
              debugLog(
                "mcp",
                "Claude Code failed to connect to %d MCP servers",
                failed.length,
              );
          }
        } else if (
          value.subtype === "compact_boundary" ||
          value.subtype === "api_retry"
        ) {
          session.streams.delete(streamParent(value));
          debugLog("claude", "Claude Code %s", value.subtype);
        } else if (
          value.subtype === "status" &&
          value.status === "compacting"
        ) {
          debugLog("claude", "Claude Code compacting");
        }
      } else if (
        value.type === "assistant" &&
        !value.error &&
        readRecord(value.message)?.model !== "<synthetic>"
      ) {
        handleAssistant(session, value);
      } else if (value.type === "stream_event") {
        handleStreamEvent(session, value);
      }
    } catch {
      session.protocolError ??= "invalid stream event";
    }
  });
  void transport.completion
    .finally(() => Promise.allSettled([trace?.close(), skills?.cleanup()]))
    .catch(() => undefined);
  let stdoutCloseTimer: ReturnType<typeof setTimeout> | undefined;
  const finishTransport = (
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    lostStdout = false,
  ) => {
    clearTimeout(startup);
    clearTimeout(stdoutCloseTimer);
    if (session.settled) return;
    const aborted =
      session.stopRequested ||
      abortController.signal.aborted ||
      transport.wasAborted();
    if (exitCode === 0 && !aborted && lifecycle.waiting) {
      lifecycle.handle({ type: "exited", clean: true });
      return;
    }
    const detail = (
      session.scrubText?.(session.stderr) ?? session.stderr
    ).trim();
    const protocolDetail = session.protocolError
      ? `; protocol error: ${session.protocolError}`
      : "";
    const oomDetail =
      exitCode === 143 || exitSignal === "SIGTERM" || exitSignal === "SIGKILL"
        ? "; possibly out of memory"
        : "";
    const status = lostStdout
      ? "stdout closed before a final result"
      : `exited before a final result with ${exitCode ?? exitSignal ?? "unknown status"}`;
    const error = errorMessage(
      session.stopRequested
        ? "Stopped by parent"
        : aborted
          ? (abortController.signal.reason ?? "Claude Code turn cancelled")
          : `Claude Code ${status}${oomDetail}${detail ? `: ${detail}` : ""}${protocolDetail}`,
    );
    lifecycle.handle(
      aborted && (options.signal?.aborted || session.stopRequested)
        ? { type: "stopped", reason: error }
        : { type: "exited", clean: false, error },
    );
    if (lostStdout) abortController.abort();
  };
  const onStdoutClose = () => {
    if (!session.settled && stdoutCloseTimer === undefined)
      stdoutCloseTimer = setTimeout(
        () => finishTransport(null, null, true),
        STDOUT_EXIT_GRACE_MS,
      );
  };
  stdout.once("close", onStdoutClose);
  stdout.once("error", onStdoutClose);
  transport.process.stdout.once("close", onStdoutClose);
  transport.process.once("exit", finishTransport);
  transport.completion
    .then(({ exitCode, exitSignal }) => finishTransport(exitCode, exitSignal))
    .catch((error) => {
      lifecycle.handle({
        type: "exited",
        clean: false,
        error: errorMessage(error),
      });
    })
    .finally(() => {
      clearTimeout(startup);
      session.exited = true;
      removeUpstreamAbort();
      if (sessions.get(sessionId) === session) sessions.delete(sessionId);
      resolveExit();
    });
  try {
    abortController.signal.throwIfAborted();
    await writeInput(session, options.prompt, options.images);
  } catch (error) {
    failInput(error);
    await transport.completion.catch(() => undefined);
    throw error;
  }
  return session;
}

async function waitForSettledExit(
  session: ClaudeSession,
  deps: ClaudeSessionDependencies,
  signal?: AbortSignal,
): Promise<void> {
  if (session.exited) return;
  const graceMs = deps.settledExitGraceMs ?? SETTLED_EXIT_GRACE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () =>
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("Claude Code turn cancelled"),
      );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  cancelled.catch(() => undefined);
  try {
    const exitedInTime = await Promise.race([
      session.exit.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
      cancelled,
    ]);
    if (!exitedInTime) {
      session.abortController.abort(
        new Error("Claude Code process replaced by a new turn"),
      );
      await Promise.race([
        confirmProcessExit(session.transport.completion, "Claude Code"),
        cancelled,
      ]);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function startSession(
  options: ClaudeTurnOptions & { sessionId: string },
  deps: ClaudeSessionDependencies,
): Promise<ClaudeSession> {
  const { sessionId } = options;
  const pending = pendingStarts.get(sessionId);
  if (pending) return pending.starting;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const starting = Promise.resolve()
    .then(async () => {
      const existing = sessions.get(sessionId);
      if (existing) {
        if (!existing.settled) return existing;
        await waitForSettledExit(existing, deps, signal);
      }
      signal.throwIfAborted();
      return launchSession({ ...options, signal }, deps);
    })
    .finally(() => pendingStarts.delete(sessionId));
  pendingStarts.set(sessionId, { starting, controller });
  return starting;
}

export async function runClaudeTurn(
  options: ClaudeTurnOptions,
  deps: ClaudeSessionDependencies = {},
): Promise<SubagentResult> {
  const sessionId =
    options.resumeSessionId ??
    options.sessionId ??
    deps.createSessionId?.() ??
    randomUUID();
  const starting = startSession({ ...options, sessionId }, deps);
  options.onStarted?.(sessionId);
  try {
    const session = await starting;
    return await session.completion;
  } catch (error) {
    return {
      agentId: `claude_${sessionId}`,
      runtimeSessionId: sessionId,
      model: options.model,
      report: "",
      success: false,
      error: errorMessage(error),
    };
  }
}

async function steerSession(
  session: ClaudeSession,
  prompt: string,
  signal?: AbortSignal,
  images?: Base64ImageContentPart[],
): Promise<"steered" | "queued" | undefined> {
  return withWriteLock(session, async () => {
    signal?.throwIfAborted();
    session.abortController.signal.throwIfAborted();
    if (session.stopRequested) throw new Error("Stopped by parent");
    if (session.settled || sessions.get(session.sessionId) !== session) {
      return undefined;
    }
    const mode = claudePermissionMode();
    if (
      mode !== session.mode &&
      (mode === "dontAsk" || session.mode === "bypassPermissions")
    )
      throw new Error(
        "Resume Claude Code after the current turn to apply stricter permissions",
      );
    const queued = !session.idleOnBackgroundTasks;
    const uuid = randomUUID();
    const input = {
      type: "user",
      uuid,
      priority: "next",
      message: {
        role: "user",
        content: [{ type: "text", text: prompt }, ...(images ?? [])],
      },
    };
    const afterWrite: Array<() => void> = [];
    session.afterWrite = afterWrite;
    try {
      await writeRaw(
        session.transport.process.stdin,
        `${JSON.stringify(input)}\n`,
      );
      session.abortController.signal.throwIfAborted();
      if (session.settled) throw new Error("Claude Code session completed");
      session.latestInputUuid = uuid;
      session.unacknowledgedInputs.add(uuid);
      if (queued) session.pendingSteers++;
      else markTurnStarted(session);
      return queued ? "queued" : "steered";
    } finally {
      session.afterWrite = undefined;
      for (const handle of afterWrite) handle();
    }
  });
}

async function deliverClaudeMessage(
  options: {
    sessionId: string;
    prompt: string;
    signal?: AbortSignal;
    images?: Base64ImageContentPart[];
  },
  deps: ClaudeSessionDependencies,
  launch?: () => Promise<ClaudeSession>,
): Promise<
  | { mode: "steered" | "resumed"; queued?: boolean; session: ClaudeSession }
  | undefined
> {
  for (;;) {
    options.signal?.throwIfAborted();
    const pending = pendingStarts.get(options.sessionId);
    if (pending) {
      await pending.starting;
      continue;
    }
    const existing = sessions.get(options.sessionId);
    if (!existing) break;
    if (existing.settled) {
      await waitForSettledExit(existing, deps, options.signal);
      continue;
    }
    const delivery = await steerSession(
      existing,
      options.prompt,
      options.signal,
      options.images,
    );
    if (!delivery) continue;
    return {
      mode: "steered",
      queued: delivery === "queued",
      session: existing,
    };
  }
  if (!launch) return undefined;
  const session = await launch();
  if (session.sessionId !== options.sessionId) {
    throw new Error("Claude Code resumed with an unexpected session ID");
  }
  return { mode: "resumed", session };
}

function steeredReceipt(
  sessionId: string,
  queued?: boolean,
): ClaudeMessageReceipt {
  return { mode: "steered", sessionId, ...(queued ? { queued: true } : {}) };
}

function trackedReceipt(session: ClaudeSession): ClaudeMessageReceipt {
  return {
    mode: "resumed",
    sessionId: session.sessionId,
    completion: session.completion,
    interrupt: async () => {
      session.abortController.abort(new Error("Claude Code turn cancelled"));
    },
  };
}

export async function sendClaudeMessage(
  options: Omit<
    ClaudeTurnOptions,
    "resumeSessionId" | "sessionId" | "onStarted"
  > & {
    sessionId: string;
  },
  deps: ClaudeSessionDependencies = {},
): Promise<ClaudeMessageReceipt> {
  options.signal?.throwIfAborted();
  const steered = await deliverClaudeMessage(options, deps);
  if (steered) return steeredReceipt(options.sessionId, steered.queued);
  if (options.beforeStart) await options.beforeStart();
  const delivered = await deliverClaudeMessage(options, deps, () =>
    startSession({ ...options, resumeSessionId: options.sessionId }, deps),
  );
  if (!delivered) throw new Error("Claude Code session did not start");
  if (delivered.mode === "steered" && !options.beforeStart)
    return steeredReceipt(options.sessionId, delivered.queued);
  return trackedReceipt(delivered.session);
}

export async function stopClaudeSession(sessionId: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  const pending = pendingStarts.get(sessionId);
  const reason = new Error("Stopped by parent");
  if (pending && (!session || session.settled)) {
    pending.controller.abort(reason);
    await confirmProcessExit(
      pending.starting.catch(() => undefined),
      "Claude Code",
    );
    return true;
  }
  if (!session) return false;
  session.stopRequested = true;
  const { stdin } = session.transport.process;
  if (!pending && !session.settled && !session.afterWrite && stdin.writable) {
    const interrupt = {
      type: "control_request",
      request_id: randomUUID(),
      request: { subtype: "interrupt" },
    };
    stdin.end(`${JSON.stringify(interrupt)}\n`);
    const escalation = setTimeout(
      () => session.abortController.abort(reason),
      500,
    );
    try {
      await confirmProcessExit(session.transport.completion, "Claude Code");
    } finally {
      clearTimeout(escalation);
    }
  } else {
    session.abortController.abort(reason);
    await confirmProcessExit(session.transport.completion, "Claude Code");
  }
  return true;
}

export function hasActiveClaudeTurn(sessionId: string): boolean {
  return (
    pendingStarts.has(sessionId) || sessions.get(sessionId)?.settled === false
  );
}

export function __resetClaudeSessionsForTests(): void {
  for (const session of sessions.values())
    session.abortController.abort(new Error("Test reset"));
  sessions.clear();
}
