import { getSubagents, updateSubagent } from "@/agent/subagent-state";
import type { SubagentResult } from "@/agent/subagents";
import { usesCloudSubagents } from "@/backend/api/subagents";
import {
  runOutsideRuntimeContext,
  runWithRuntimeContext,
} from "@/runtime-context";
import { validateAgentFiles } from "@/tools/impl/agent-files";
import {
  hasActiveAntigravityTurn,
  stopAntigravitySession,
} from "@/tools/impl/antigravity-session";
import { REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS } from "@/tools/impl/claude-steer-timeouts";
import {
  hasActiveClaudeTurn,
  type sendClaudeMessage,
  stopClaudeSession,
} from "@/tools/impl/claude-stream-session";
import { waitForCloudRepositoryClones } from "@/tools/impl/cloud-repository-wait";
import {
  hasActiveCodexTurn,
  type sendCodexMessage,
  stopCodexSession,
} from "@/tools/impl/codex-app-server";
import {
  hasActiveCursorTurn,
  ownsCursorSession,
  type sendCursorMessage,
} from "@/tools/impl/cursor-session";
import {
  type ExternalWorkerResumeEnvDependencies,
  isExternalCodingAgentType,
  parseExternalCodingAgentId,
} from "@/tools/impl/external-coding-agent";
import { trackExternalFollowupCompletion } from "@/tools/impl/external-coding-agent-task";
import {
  finishExternalTurnCapture,
  runExternalTurn,
} from "@/tools/impl/external-turn";
import {
  getNativeSessionOwner,
  type NativeSessionCaptureReservation,
  reserveNativeSessionCapture,
} from "@/tools/impl/native-session-capture";
import { readNativeSessionOwner } from "@/tools/impl/native-session-owner";
import { backgroundTasks, getNextTaskId } from "@/tools/impl/process_manager";
import { task_stop } from "@/tools/impl/task-stop";
import { bufferExternalWorkerProgress } from "@/tools/impl/task-transcript";
import type {
  SubagentMessageCommand,
  SubagentMessageResponse,
  SubagentStopCommand,
  SubagentStopResponse,
} from "@/types/subagent-protocol";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import type { ConversationRuntime } from "@/websocket/listener/types";
import { cancelPendingRepositoryLaunch } from "./subagents";

const DEDUPE_TTL_MS = 30_000;
const responses = new Map<
  string,
  { expiresAt: number; response: Promise<SubagentMessageResponse> }
>();

const resumeStarts = new Map<
  string,
  {
    started: Promise<void>;
    signal: AbortSignal;
    waitForClones: typeof waitForCloudRepositoryClones;
  }
>();

function sharedCloneWait(
  wait = waitForCloudRepositoryClones,
): typeof waitForCloudRepositoryClones {
  let clones: Promise<void> | undefined;
  return (repositories, options) => {
    clones ??= wait(repositories, options);
    return clones;
  };
}

function dedupeKey(command: SubagentMessageCommand): string {
  return JSON.stringify([
    command.runtime.agent_id,
    command.runtime.conversation_id,
    command.agent_id,
    command.request_id,
  ]);
}

function findOwnedTask(runtime: ConversationRuntime, agentId: string) {
  const ids = new Set(
    getSubagents()
      .filter(
        (entry) =>
          entry.agentId === agentId && entry.parentAgentId === runtime.agentId,
      )
      .map((entry) => entry.id),
  );
  const owned = [...backgroundTasks.entries()].filter(
    ([, task]) => task.subagentId && ids.has(task.subagentId),
  );
  return (
    owned.findLast(([, task]) => task.status === "running") ?? owned.at(-1)
  );
}

function nativeSessionOwner(agentId: string) {
  const target = parseExternalCodingAgentId(agentId);
  if (!target || target.computer) return undefined;
  if (target.type === "antigravity" || target.type === "cursor")
    return readNativeSessionOwner(target.type, target.sessionId);
  if (target.type !== "claude-code" && target.type !== "codex")
    return undefined;
  return getNativeSessionOwner(
    target.type === "claude-code" ? "claude_code" : "codex",
    target.sessionId,
  );
}

function ownsNativeSession(
  runtime: ConversationRuntime,
  agentId: string,
): boolean {
  const target = parseExternalCodingAgentId(agentId);
  if (runtime.agentId && target?.type === "cursor" && !target.computer)
    return ownsCursorSession(runtime.agentId, target.sessionId);
  return nativeSessionOwner(agentId)?.agentId === runtime.agentId;
}

function ownsRegisteredWorker(
  command: SubagentMessageCommand | SubagentStopCommand,
  parent: ConversationRuntime,
  deviceId: string | undefined,
  owner = nativeSessionOwner(command.agent_id),
): boolean {
  const workerId = command.worker_session_id;
  return (
    owner !== undefined &&
    owner.agentId === parent.agentId &&
    owner.conversationId === parent.conversationId &&
    (workerId === undefined ||
      workerId === command.agent_id ||
      workerId === parseExternalCodingAgentId(command.agent_id)?.sessionId ||
      (deviceId !== undefined &&
        workerId === `${command.agent_id}@${deviceId}`))
  );
}

function subagentAccessError(agentId: string): string {
  const known =
    getSubagents().some((entry) => entry.agentId === agentId) ||
    nativeSessionOwner(agentId);
  return known
    ? "Subagent does not belong to this conversation"
    : `Subagent ${agentId} was not found on this computer`;
}

function runtimeContext(
  parent: ConversationRuntime,
  command: SubagentMessageCommand,
) {
  return {
    agentId: parent.agentId,
    conversationId: parent.conversationId,
    actingUserId: command.runtime.acting_user_id,
    workingDirectory: getConversationWorkingDirectory(
      parent.listener,
      parent.agentId,
      parent.conversationId,
    ),
    skillSources: parent.skillSources,
    bundledSkills: parent.bundledSkills,
    workspaceSandbox: parent.workspaceSandbox,
    executionSettings: parent.executionSettings,
  };
}

export async function handleSubagentMessageCommand(
  command: SubagentMessageCommand,
  parent: ConversationRuntime,
  deps: {
    sendClaude?: typeof sendClaudeMessage;
    sendCodex?: typeof sendCodexMessage;
    sendCursor?: typeof sendCursorMessage;
    track?: typeof trackExternalFollowupCompletion;
    deviceId?: string;
    hasActiveTurn?: () => boolean;
    reserveCapture?: typeof reserveNativeSessionCapture;
    workerEnv?: ExternalWorkerResumeEnvDependencies;
    waitForCloudRepositoryClones?: typeof waitForCloudRepositoryClones;
    now?: () => number;
  } = {},
): Promise<SubagentMessageResponse> {
  const now = (deps.now ?? Date.now)();
  const key = dedupeKey(command);
  for (const [id, cached] of responses) {
    if (cached.expiresAt <= now) responses.delete(id);
  }
  const cached = responses.get(key);
  if (cached) return cached.response;

  let resumeStarted: Promise<void> | undefined;
  const response = (async (): Promise<SubagentMessageResponse> => {
    const base = {
      type: "subagent_message_response" as const,
      request_id: command.request_id,
      runtime: command.runtime,
    };
    try {
      if (
        parent.agentId !== command.runtime.agent_id ||
        parent.conversationId !== command.runtime.conversation_id
      )
        throw new Error("Parent runtime does not match the message request");
      if (
        !findOwnedTask(parent, command.agent_id) &&
        !ownsNativeSession(parent, command.agent_id)
      )
        throw new Error(subagentAccessError(command.agent_id));
      const target = parseExternalCodingAgentId(command.agent_id);
      if (!target || target.computer || !isExternalCodingAgentType(target.type))
        throw new Error("Invalid external coding agent ID");
      if (!target.sessionId)
        throw new Error("External coding agent ID has no session ID");
      const sessionId = target.sessionId;
      const owner = nativeSessionOwner(command.agent_id);
      const workerSessionId = command.worker_session_id;
      const workerOwnsStatus =
        command.persist_status === true &&
        workerSessionId !== undefined &&
        usesCloudSubagents();
      if (
        (command.persist_status || workerSessionId !== undefined) &&
        !ownsRegisteredWorker(command, parent, deps.deviceId, owner)
      )
        throw new Error(subagentAccessError(command.agent_id));
      const traceContext = {
        parent_agent_id: parent.agentId,
        parent_conversation_id: parent.conversationId,
        task_id: getNextTaskId(),
        actingUserId: command.runtime.acting_user_id,
      };
      if (target.type === "opencode")
        throw new Error("Remote OpenCode steering is not supported");

      let captureReservation: NativeSessionCaptureReservation | undefined;
      const source = target.type === "claude-code" ? "claude_code" : "codex";
      const context = runtimeContext(parent, command);
      const progress = bufferExternalWorkerProgress();
      const resumeKey = JSON.stringify([
        command.runtime.agent_id,
        command.agent_id,
      ]);
      const pending = resumeStarts.get(resumeKey);
      const waitForClones =
        pending?.waitForClones ??
        sharedCloneWait(deps.waitForCloudRepositoryClones);
      const send = (signal?: AbortSignal) =>
        runOutsideRuntimeContext(() =>
          runWithRuntimeContext(context, async () => {
            signal?.throwIfAborted();
            const files = await validateAgentFiles(command.file_paths);
            return runExternalTurn({
              mode: "resume",
              type: target.type,
              sessionId,
              taskId: traceContext.task_id,
              prompt: command.message,
              files,
              signal,
              parentAgentId: command.runtime.agent_id,
              parentConversationId: parent.conversationId,
              actingUserId: command.runtime.acting_user_id,
              owner: owner?.agentId === parent.agentId ? owner : undefined,
              listeners: progress.listeners,
              workerEnv: deps.workerEnv,
              waitForCloudRepositoryClones: waitForClones,
              sendClaude: deps.sendClaude,
              sendCodex: deps.sendCodex,
              sendCursor: deps.sendCursor,
              beforeStart: async () => {
                signal?.throwIfAborted();
                captureReservation = await (
                  deps.reserveCapture ?? reserveNativeSessionCapture
                )(source, sessionId, {
                  agentId: command.runtime.agent_id,
                  conversationId: command.runtime.conversation_id,
                  actingUserId: command.runtime.acting_user_id,
                });
              },
            });
          }),
        );
      const track = (
        completion: Promise<SubagentResult>,
        interrupt: () => Promise<void>,
      ) => {
        const tracked = (deps.track ?? trackExternalFollowupCompletion)({
          taskId: traceContext.task_id,
          type: target.type,
          agentId: command.agent_id,
          message: command.message,
          parentScope: {
            agentId: command.runtime.agent_id,
            conversationId: command.runtime.conversation_id,
            actingUserId: command.runtime.acting_user_id,
          },
          completion,
          interrupt,
          get captureReservation() {
            return captureReservation;
          },
          toolCallId: command.tool_call_id,
          persistedWorkerSessionId: workerSessionId,
          publishResult:
            command.publish_result === true || !command.persist_status,
          persistStatus: command.persist_status === true,
          emitCompletionNotification: Boolean(
            command.notify_parent_on_completion,
          ),
          claimsParentRuntime: false,
        });
        updateSubagent(tracked.subagentId, { agentId: command.agent_id });
        progress.attach(tracked.subagentId);
      };

      const active =
        deps.hasActiveTurn?.() ??
        (target.type === "codex"
          ? hasActiveCodexTurn(sessionId)
          : target.type === "claude-code"
            ? hasActiveClaudeTurn(sessionId)
            : target.type === "cursor"
              ? hasActiveCursorTurn(command.runtime.agent_id, sessionId)
              : hasActiveAntigravityTurn(command.runtime.agent_id, sessionId));
      const reserveStart = (signal: AbortSignal) => {
        const started = Promise.withResolvers<void>();
        resumeStarts.set(resumeKey, {
          started: started.promise,
          signal,
          waitForClones,
        });
        void started.promise.then(() => {
          if (resumeStarts.get(resumeKey)?.started === started.promise)
            resumeStarts.delete(resumeKey);
        });
        return started;
      };
      if (!pending && !active) {
        const controller = new AbortController();
        let interruptTurn: (() => Promise<void>) | undefined;
        const interrupt = async () => {
          controller.abort(new Error("Stopped by parent"));
          await interruptTurn?.();
        };
        const started = reserveStart(controller.signal);
        const completion = Promise.resolve().then(async () => {
          try {
            const receipt = await send(controller.signal);
            if (receipt.mode === "steered" && !receipt.completion) {
              controller.signal.throwIfAborted();
              return { agentId: command.agent_id, report: "", success: true };
            }
            if (
              !receipt.completion ||
              (!receipt.interrupt && receipt.mode !== "steered")
            )
              throw new Error(
                "External coding agent returned an incomplete receipt",
              );
            interruptTurn = receipt.interrupt;
            if (controller.signal.aborted)
              await interruptTurn?.().catch(() => undefined);
            started.resolve();
            return await receipt.completion;
          } catch (error) {
            return {
              agentId: command.agent_id,
              runtimeSessionId: sessionId,
              success: false,
              report: "",
              error: error instanceof Error ? error.message : String(error),
            };
          } finally {
            started.resolve();
          }
        });
        try {
          track(completion, interrupt);
        } catch (error) {
          await interrupt();
          throw error;
        }
        resumeStarted = started.promise;
        return {
          ...base,
          success: true,
          delivery: "resumed",
          ...(workerOwnsStatus && { worker_persists_status: true as const }),
        };
      }

      const waiting = pending && reserveStart(pending.signal);
      try {
        if (pending) await pending.started;
        const receipt = await send(pending?.signal);
        if (receipt.mode === "steered" || receipt.mode === "continued")
          return {
            ...base,
            success: true,
            delivery:
              "queued" in receipt && receipt.queued ? "queued" : "steered",
          };
        if (!receipt.completion || !receipt.interrupt)
          throw new Error(
            "External coding agent returned an incomplete receipt",
          );
        const completion = receipt.completion;
        try {
          track(completion, receipt.interrupt);
        } catch (error) {
          await receipt.interrupt().catch(() => undefined);
          void finishExternalTurnCapture(
            completion,
            captureReservation,
            source,
            sessionId,
          );
          throw error;
        }
        return {
          ...base,
          success: true,
          delivery: "resumed",
          ...(workerOwnsStatus && { worker_persists_status: true as const }),
        };
      } finally {
        waiting?.resolve();
      }
    } catch (error) {
      return {
        ...base,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  })();
  responses.set(key, {
    expiresAt: now + REMOTE_SUBAGENT_MESSAGE_DEDUPE_PENDING_TTL_MS,
    response,
  });
  const result = await response;
  const finishDedupe = () => {
    if (responses.get(key)?.response !== response) return;
    if (!result.success) responses.delete(key);
    else
      responses.set(key, {
        expiresAt: (deps.now ?? Date.now)() + DEDUPE_TTL_MS,
        response,
      });
  };
  if (resumeStarted) void resumeStarted.then(finishDedupe);
  else finishDedupe();
  return result;
}

export async function handleSubagentStopCommand(
  command: SubagentStopCommand,
  parent: ConversationRuntime,
  deviceId?: string,
): Promise<SubagentStopResponse> {
  const base: SubagentStopResponse = {
    type: "subagent_stop_response",
    request_id: command.request_id,
    runtime: command.runtime,
    agent_id: command.agent_id,
    success: false,
    stopped: false,
  };
  if (
    parent.agentId !== command.runtime.agent_id ||
    parent.conversationId !== command.runtime.conversation_id
  )
    return { ...base, error: "Parent runtime does not match the stop request" };
  if (
    command.worker_session_id !== undefined &&
    !ownsRegisteredWorker(command, parent, deviceId)
  )
    return { ...base, error: subagentAccessError(command.agent_id) };
  if (
    !command.worker_session_id &&
    cancelPendingRepositoryLaunch(parent, command.agent_id)
  )
    return { ...base, success: true, stopped: true };
  const owned = findOwnedTask(parent, command.agent_id);
  let nativeStopped = false;
  if (
    (!owned || owned[1].status !== "running") &&
    ownsNativeSession(parent, command.agent_id)
  ) {
    const target = parseExternalCodingAgentId(command.agent_id);
    try {
      if (target && !target.computer) {
        if (target.type === "antigravity")
          nativeStopped = await stopAntigravitySession(target.sessionId);
        if (!owned && target.type === "claude-code")
          nativeStopped = await stopClaudeSession(target.sessionId);
        if (!owned && target.type === "codex")
          nativeStopped = await stopCodexSession(target.sessionId);
      }
    } catch (error) {
      return {
        ...base,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (!owned) {
    if (ownsNativeSession(parent, command.agent_id))
      return {
        ...base,
        success: true,
        stopped: nativeStopped,
        cleanup_confirmed: true,
      };
    return { ...base, error: subagentAccessError(command.agent_id) };
  }
  const [taskId, task] = owned;
  if (task.status !== "running")
    return { ...base, success: true, stopped: true, cleanup_confirmed: true };
  if (!task.abortController)
    return { ...base, error: "Subagent could not be stopped" };
  const result = await task_stop({ task_id: taskId });
  return {
    ...base,
    success: result.killed,
    stopped: result.killed,
    cleanup_confirmed: result.killed,
    error: result.output,
  };
}

export function __resetSubagentControlDedupeForTests(): void {
  responses.clear();
}
