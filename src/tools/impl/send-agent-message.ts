import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { actingUserRequestOptions } from "@/agent/acting-user";
import {
  resolveChildSubagent,
  trackChildSend,
  trackPersistedChildSend,
} from "@/agent/subagents/child-send-tracking";
import {
  lookupDetachedConversationParentAddress,
  resolveEffectiveAgentId,
} from "@/agent/subagents/ephemeral-subagent";
import { type Backend, getBackend } from "@/backend";
import {
  buildAgentMessageRecoveryCommands,
  buildAgentSendContent,
  buildAgentSendReminder,
  normalizeAgentMessageComputer,
  resolveAgentMessageDestination,
  validateAddress,
} from "@/backend/api/agent-message";
import {
  enqueueConversationMessage,
  isProvenCloudApiShutdownRejection,
} from "@/backend/api/conversation-enqueue";
import { ApiRequestError } from "@/backend/api/request";
import { resumeSubagentWriter } from "@/backend/api/subagents";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserAttribution,
  getRuntimeContext,
} from "@/runtime-context";
import {
  getRuntimeExecutionEnv,
  type RuntimeExecutionSettings,
} from "@/runtime-execution-settings";
import { isExternalAgentHarnessOnly } from "@/tools/subagent-tool-policy";
import { debugLog } from "@/utils/debug";
import {
  electronRunAsNodeEnv,
  resolveLettaCliLauncher,
} from "@/utils/letta-cli-launcher";
import { readSubagentDepth } from "@/utils/subagent-depth-env";
import {
  agentFileContent,
  SUBAGENT_FILE_PATHS_ENV,
  stageAgentFiles,
  validateAgentFiles,
} from "./agent-files";
import type { sendClaudeMessage } from "./claude-stream-session";
import type { sendCodexMessage } from "./codex-app-server";
import {
  type ExternalWorkerResumeEnvDependencies,
  parseExternalCodingAgentId,
} from "./external-coding-agent";
import { trackExternalFollowupCompletion } from "./external-coding-agent-task";
import { modelOutputListeners } from "./external-tool-call";
import { finishExternalTurnCapture, runExternalTurn } from "./external-turn";
import {
  type NativeSessionCaptureReservation,
  reserveNativeSessionCapture,
} from "./native-session-capture";
import { readNativeSessionOwner } from "./native-session-owner";
import { getNextTaskId } from "./process_manager";
import { sendRemoteExternalCodingAgentMessage } from "./remote-external-coding-agent";
import { RemoteFollowUpUnconfirmedError } from "./remote-follow-up-retry";
import { openExternalResumePersistence } from "./subagent-persistence";
import { bufferExternalWorkerProgress } from "./task-transcript";

const QUEUED_NOTE =
  "The worker is in a long tool call and hasn't stopped yet. Your message is queued and will be handled when it does; don't resend it.";
const BACKGROUND_NOTE =
  "A <task-notification> will be delivered automatically when the turn finishes. No need to poll the output file.";

interface SendAgentMessageArgs {
  file_paths?: string[];
  message: string;
  agent_id?: string;
  conversation_id?: string;
  computer?: string | null;
  signal?: AbortSignal;
}

interface SendAgentMessageDeps {
  backend?: Pick<
    Backend,
    | "capabilities"
    | "retrieveConversation"
    | "createConversation"
    | "retrieveAgent"
  >;
  enqueue?: typeof enqueueConversationMessage;
  trackChildSend?: typeof trackChildSend;
  sendClaudeMessage?: typeof sendClaudeMessage;
  sendCodexMessage?: typeof sendCodexMessage;
  trackExternalFollowup?: typeof trackExternalFollowupCompletion;
  sendRemoteExternalMessage?: typeof sendRemoteExternalCodingAgentMessage;
  workerEnv?: ExternalWorkerResumeEnvDependencies;
  spawnLocal?: (command: string, args: string[], filePaths?: string[]) => void;
}

export function buildLocalSendArgs(
  destination: { agentId?: string; conversationId: string },
  message: string,
): string[] {
  return [
    "--backend",
    "local",
    "-p",
    ...(destination.conversationId === "default" && destination.agentId
      ? ["--agent", destination.agentId]
      : []),
    "--conv",
    destination.conversationId,
    message,
  ];
}

function spawnDetached(
  command: string,
  args: string[],
  filePaths?: string[],
): void {
  const child = spawn(command, args, {
    cwd: getCurrentWorkingDirectory(),
    env: {
      ...getRuntimeExecutionEnv(
        process.env,
        getRuntimeContext()?.executionSettings,
      ),
      ...electronRunAsNodeEnv(command),
      [SUBAGENT_FILE_PATHS_ENV]: filePaths
        ? JSON.stringify(filePaths)
        : undefined,
    },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (error) =>
    debugLog("SendAgentMessage", "Local send failed to start", error),
  );
  child.unref();
}

const FULL_CONVERSATION_ID =
  /^conv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function checkConversationId(id: string | undefined): void {
  if (!id || id === "default" || FULL_CONVERSATION_ID.test(id)) return;
  const shown = JSON.stringify(id);
  if (id.startsWith("agent-")) {
    throw new Error(
      `conversation_id ${shown} is an agent ID; pass it as agent_id instead.`,
    );
  }
  if (id.startsWith("conv-")) {
    throw new Error(
      `conversation_id ${shown} is not a full conversation ID (conv-<uuid>); truncated IDs are rejected. Pass the full conversation ID.`,
    );
  }
}

function resolveParentAddress(
  settings: RuntimeExecutionSettings | undefined,
): { agentId: string; conversationId: string } | undefined {
  const env = getRuntimeExecutionEnv(process.env, settings);
  const agentId = env.LETTA_PARENT_AGENT_ID;
  const conversationId = env.LETTA_PARENT_CONVERSATION_ID;
  if (readSubagentDepth(env) === 0 || !agentId || !conversationId) return;
  return { agentId, conversationId };
}

export async function send_agent_message(
  args: SendAgentMessageArgs,
  deps: SendAgentMessageDeps = {},
): Promise<{ content: string; status: "success" | "error" }> {
  const clientMessageId = randomUUID();
  let submissionAttempted = false;
  let destination: { agentId?: string; conversationId: string } | undefined;
  try {
    if (!args.message?.trim()) throw new Error("Message must not be empty.");
    const files = await validateAgentFiles(args.file_paths);
    const context = getRuntimeContext();
    const env = getRuntimeExecutionEnv(process.env, context?.executionSettings);
    const effectiveAgentId = resolveEffectiveAgentId(
      context?.agentId ?? undefined,
      env,
    );
    const detachedParent =
      context?.detachedParentAddress ??
      ((!effectiveAgentId || effectiveAgentId.startsWith("conv-")) &&
      context?.conversationId
        ? await lookupDetachedConversationParentAddress(
            context.conversationId,
            deps.backend ?? getBackend(),
          )
        : undefined);
    const senderAgentId = validateAddress(
      detachedParent?.agentId ?? effectiveAgentId,
      "agent",
    );
    const senderConversationId = validateAddress(
      context?.conversationId ?? undefined,
      "conversation",
    );
    if (!senderAgentId || !senderConversationId) {
      throw new Error(
        "SendAgentMessage requires the calling agent and conversation.",
      );
    }
    const sender = {
      agentId: senderAgentId,
      conversationId: senderConversationId,
    };
    const externalTarget = parseExternalCodingAgentId(args.agent_id);
    if (externalTarget) {
      if (args.conversation_id) {
        throw new Error(
          "External coding-agent IDs cannot be combined with conversation_id.",
        );
      }
      if (normalizeAgentMessageComputer(args.computer)) {
        throw new Error(
          "External coding-agent sessions run on their original computer; omit computer.",
        );
      }
      args.signal?.throwIfAborted();
      const parentScope = sender;
      if (externalTarget.computer) {
        const receipt = await (
          deps.sendRemoteExternalMessage ?? sendRemoteExternalCodingAgentMessage
        )(
          {
            agentId: args.agent_id as string,
            message: args.message,
            signal: args.signal,
            ...(files.length && { files }),
            parentScope: {
              ...parentScope,
              actingUserId: getRuntimeActingUserAttribution(),
            },
          },
          {
            track:
              deps.trackExternalFollowup ?? trackExternalFollowupCompletion,
          },
        );
        return {
          content: JSON.stringify({
            status: "accepted",
            agent_id: args.agent_id,
            delivery:
              receipt.delivery === "queued"
                ? "remote/queued"
                : receipt.delivery === "steered"
                  ? "remote/steer"
                  : "remote/resume",
            note:
              receipt.delivery === "queued"
                ? QUEUED_NOTE
                : receipt.taskId
                  ? BACKGROUND_NOTE
                  : undefined,
            ...(receipt.taskId ? { task_id: receipt.taskId } : {}),
            ...(receipt.outputFile ? { output_file: receipt.outputFile } : {}),
          }),
          status: "success",
        };
      }
      const { type, sessionId } = externalTarget;
      const actingUserId = getRuntimeActingUserAttribution();
      const source = type === "claude-code" ? "claude_code" : type;
      const native = source === "claude_code" || source === "codex";
      const owner = readNativeSessionOwner(source, sessionId);
      const taskId = getNextTaskId();
      const progress = bufferExternalWorkerProgress();
      const firstModelOutput = Promise.withResolvers<void>();
      let captureReservation: NativeSessionCaptureReservation | undefined;
      const agentId = args.agent_id as string;
      const receipt = await runExternalTurn({
        mode: "resume",
        type,
        sessionId,
        taskId,
        prompt: args.message,
        files,
        parentAgentId: parentScope.agentId,
        parentConversationId: parentScope.conversationId,
        signal: args.signal,
        actingUserId,
        owner: owner?.agentId === parentScope.agentId ? owner : undefined,
        listeners: modelOutputListeners(
          progress.listeners,
          firstModelOutput.resolve,
        ),
        workerEnv: deps.workerEnv,
        sendClaude: deps.sendClaudeMessage,
        sendCodex: deps.sendCodexMessage,
        ...(native && {
          openStatusWriter: openExternalResumePersistence(
            parentScope.conversationId,
            agentId,
            actingUserId,
          ),
          beforeStart: async () => {
            captureReservation = await reserveNativeSessionCapture(
              source,
              sessionId,
              { ...parentScope, actingUserId },
            );
          },
        }),
      }).catch(async (error: unknown) => {
        if (native)
          await finishExternalTurnCapture(
            Promise.resolve(),
            captureReservation,
            source,
            sessionId,
          );
        throw error;
      });
      const accepted = (delivery: string, extra?: object) => ({
        content: JSON.stringify({
          status: "accepted",
          agent_id: agentId,
          delivery,
          ...extra,
        }),
        status: "success" as const,
      });
      if (receipt.mode === "steered") {
        switch (type) {
          case "codex":
            return accepted("turn/steer", { turn_id: receipt.turnId });
          case "claude-code":
            return receipt.queued
              ? accepted("stream/queued", { note: QUEUED_NOTE })
              : accepted("stream/interrupt");
          case "antigravity":
            return accepted(receipt.queued ? "queued" : "session/prompt");
          case "cursor":
            return accepted("run/steer");
          case "opencode":
            return accepted("session/abort+prompt");
        }
      }
      if (!receipt.completion || !receipt.interrupt)
        throw new Error(
          "External coding agent returned an incomplete background-task receipt",
        );
      if (receipt.mode === "continued") {
        const output = receipt.lifecycle?.taskOutput;
        return accepted("turn/start", {
          turn_id: receipt.turnId,
          task_id: output?.taskId,
          output_file: output?.outputFile,
          note: output?.taskId ? BACKGROUND_NOTE : undefined,
        });
      }
      try {
        const tracked = (
          deps.trackExternalFollowup ?? trackExternalFollowupCompletion
        )({
          taskId,
          type,
          agentId,
          message: args.message,
          parentScope: { ...parentScope, actingUserId },
          firstModelOutput: firstModelOutput.promise,
          lifecycle: receipt.lifecycle,
          sessionPersistsStatus: type === "claude-code",
          completion: receipt.completion,
          interrupt: receipt.interrupt,
          captureReservation,
        });
        progress.attach(tracked.subagentId);
        const output = {
          task_id: tracked.taskId,
          output_file: tracked.outputFile,
          note: BACKGROUND_NOTE,
        };
        return type === "codex"
          ? accepted("turn/start", { turn_id: receipt.turnId, ...output })
          : accepted(
              type === "claude-code" ? "resume/start" : "session/prompt",
              output,
            );
      } catch (error) {
        await receipt.interrupt().catch(() => undefined);
        if (native)
          void finishExternalTurnCapture(
            receipt.completion,
            captureReservation,
            source,
            sessionId,
          );
        throw error;
      }
    }

    checkConversationId(args.conversation_id);
    const backend = deps.backend ?? getBackend();
    const computer = normalizeAgentMessageComputer(args.computer);
    const actingUserId = getRuntimeActingUserAttribution();
    if (!actingUserId) {
      debugLog("SendAgentMessage", "Sending without X-Letta-Acting-User-Id", {
        senderAgentId: sender.agentId,
        senderConversationId: sender.conversationId,
        targetAgentId: args.agent_id,
        targetConversationId: args.conversation_id,
      });
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(args.signal ? [args.signal] : []),
    ]);
    signal.throwIfAborted();
    const parent =
      args.agent_id || args.conversation_id
        ? undefined
        : detachedParent?.conversationId
          ? detachedParent
          : resolveParentAddress(context?.executionSettings);
    if (!args.agent_id && !args.conversation_id && detachedParent && !parent) {
      throw new Error(
        "Cannot recover the parent conversation for this ephemeral subagent. Supply conversation_id explicitly; the parent agent ID alone does not identify the launching conversation.",
      );
    }
    const agentId = parent?.agentId ?? args.agent_id;
    const conversationId = parent?.conversationId ?? args.conversation_id;
    const externalOnly = isExternalAgentHarnessOnly();
    if (
      externalOnly &&
      agentId === sender.agentId &&
      (!conversationId || conversationId === "default")
    ) {
      throw new Error(
        "SendAgentMessage cannot start a new conversation of your own agent or send to its default conversation in external-only mode. Use Handoff with an external harness.",
      );
    }
    destination = await resolveAgentMessageDestination(
      {
        agentId,
        conversationId,
        senderAgentId: sender.agentId,
        actingUserId,
        currentConversation: sender,
      },
      backend,
      signal,
    );
    if (
      externalOnly &&
      computer &&
      backend.capabilities.environmentRouting &&
      conversationId &&
      conversationId !== "default"
    ) {
      const target = await backend.retrieveConversation(conversationId, {
        signal,
        ...actingUserRequestOptions(actingUserId),
      });
      if (target.agent_id === sender.agentId) {
        throw new Error(
          "SendAgentMessage cannot select a computer for an existing conversation of your own agent in external-only mode. Omit computer to message the existing conversation, or use Handoff with an external harness to run work on another computer.",
        );
      }
    }
    signal.throwIfAborted();
    if (!backend.capabilities.environmentRouting) {
      const launcher = resolveLettaCliLauncher(
        buildLocalSendArgs(
          destination,
          buildAgentSendReminder(sender, true) + args.message,
        ),
      );
      submissionAttempted = true;
      (deps.spawnLocal ?? spawnDetached)(
        launcher.command,
        launcher.args,
        ...(files.length ? [files.map((file) => file.source)] : []),
      );
      return {
        content: JSON.stringify({
          status: "spawned",
          conversation_id: destination.conversationId,
        }),
        status: "success",
      };
    }
    let sharedDevice =
      files.length &&
      context?.environmentDeviceId &&
      (computer === context.environmentDeviceId ||
        computer === context.connectionId)
        ? context.environmentDeviceId
        : undefined;
    if (
      files.length &&
      !computer &&
      context?.environmentDeviceId &&
      context.connectionId &&
      destination.agentId
    ) {
      try {
        const { getAgentRuntimeStatus } = await import("@/backend/api/agents");
        const snapshot = await getAgentRuntimeStatus(
          destination.agentId,
          [destination.conversationId],
          args.signal,
        );
        if (
          snapshot.statuses.some(
            (entry) =>
              entry.conversation_id === destination?.conversationId &&
              !entry.has_conflicting_listeners &&
              entry.active_harness?.connection_id === context.connectionId,
          )
        )
          sharedDevice = context.environmentDeviceId;
      } catch (err) {
        if (args.signal?.aborted) throw err;
      }
    }
    const staged =
      files.length && !sharedDevice
        ? await stageAgentFiles(
            files,
            { ...destination, computer, actingUserId },
            args.signal,
          )
        : undefined;
    const deviceId = staged?.deviceId ?? sharedDevice;
    const content = await agentFileContent(
      buildAgentSendContent(sender, true, args.message),
      staged?.files ?? files,
    );
    submissionAttempted = true;
    const receipt = await (deps.enqueue ?? enqueueConversationMessage)(
      {
        ...destination,
        clientMessageId,
        content,
        ...(deviceId && { deviceId }),
        computer,
        actingUserId,
      },
      signal,
    );
    const child = receipt.agent_id
      ? await resolveChildSubagent(backend, receipt.agent_id, sender.agentId)
      : null;
    const persistRun = resumeSubagentWriter(
      sender.conversationId,
      { conversation_id: receipt.conversation_id },
      actingUserId,
    );
    if (child) {
      (deps.trackChildSend ?? trackChildSend)({
        receipt,
        child,
        ...(persistRun && { persistRun: persistRun.update }),
        prompt: args.message,
        parentScope: {
          agentId: sender.agentId,
          conversationId: sender.conversationId,
        },
      });
    } else if (persistRun) {
      trackPersistedChildSend(receipt, persistRun);
    }
    return {
      content: JSON.stringify({
        ...receipt,
        ...buildAgentMessageRecoveryCommands({
          agentId: receipt.agent_id,
          conversationId: receipt.conversation_id,
        }),
      }),
      status: "success",
    };
  } catch (error) {
    const unknown =
      error instanceof RemoteFollowUpUnconfirmedError ||
      (submissionAttempted &&
        !(
          error instanceof ApiRequestError &&
          error.status >= 400 &&
          error.status < 500
        ) &&
        !isProvenCloudApiShutdownRejection(error));
    return {
      content: JSON.stringify({
        status: unknown ? "acceptance_unknown" : "submission_failed",
        error: error instanceof Error ? error.message : String(error),
        client_message_id: clientMessageId,
        ...(destination
          ? {
              ...(destination.agentId ? { agent_id: destination.agentId } : {}),
              conversation_id: destination.conversationId,
            }
          : {}),
        ...(error instanceof ApiRequestError
          ? { http_status: error.status }
          : {}),
        ...(unknown
          ? {
              guidance:
                "Inspect the conversation before resending; the message may already have been accepted.",
            }
          : {}),
      }),
      status: "error",
    };
  }
}
