import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { actingUserRequestOptions } from "@/agent/acting-user";
import {
  resolveChildSubagent,
  trackChildSend,
  trackPersistedChildSend,
} from "@/agent/subagents/child-send-tracking";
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
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { isExternalAgentHarnessOnly } from "@/tools/subagent-tool-policy";
import { debugLog } from "@/utils/debug";
import { resolveLettaCliLauncher } from "@/utils/letta-cli-launcher";
import { readSubagentDepth } from "@/utils/subagent-depth-env";
import { sendAntigravityMessage } from "./antigravity-session";
import { sendClaudeMessage } from "./claude-stream-session";
import { sendCodexMessage } from "./codex-app-server";
import { sendCursorMessage } from "./cursor-session";
import {
  buildExternalWorkerResumeEnv,
  type ExternalWorkerResumeEnvDependencies,
  parseExternalCodingAgentId,
  resolveExternalCodingAgentSecretEnv,
  scrubExternalWorkerResult,
} from "./external-coding-agent";
import { trackExternalFollowupCompletion } from "./external-coding-agent-task";
import { resolveExternalCodingAgentSkillRoots } from "./external-skill-workspaces";
import { modelOutputListeners } from "./external-tool-call";
import {
  type NativeSessionCaptureReservation,
  reportNativeSessionCaptureFailure,
  reserveNativeSessionCapture,
} from "./native-session-capture";
import { readNativeSessionOwner } from "./native-session-owner";
import { sendOpenCodeMessage } from "./opencode-session";
import { getNextTaskId } from "./process_manager";
import { sendRemoteExternalCodingAgentMessage } from "./remote-external-coding-agent";
import { openExternalResumePersistence } from "./subagent-persistence";

const QUEUED_NOTE =
  "The worker is in a long tool call and hasn't stopped yet. Your message is queued and will be handled when it does; don't resend it.";

interface SendAgentMessageArgs {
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
  spawnLocal?: (command: string, args: string[]) => void;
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

function spawnDetached(command: string, args: string[]): void {
  const child = spawn(command, args, {
    cwd: getCurrentWorkingDirectory(),
    env: getRuntimeExecutionEnv(
      process.env,
      getRuntimeContext()?.executionSettings,
    ),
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

function finishUntrackedNativeCapture(
  completion: Promise<unknown>,
  reservation: NativeSessionCaptureReservation | undefined,
  source: "claude_code" | "codex",
  sessionId: string,
): void {
  if (!reservation) return;
  void completion
    .then(
      () => reservation.capture(),
      () => reservation.capture(),
    )
    .catch((error) =>
      reportNativeSessionCaptureFailure(source, sessionId, error),
    );
}

async function finishFailedNativeStartCapture(
  reservation: NativeSessionCaptureReservation | undefined,
  source: "claude_code" | "codex",
  sessionId: string,
): Promise<void> {
  if (!reservation) return;
  try {
    await reservation.capture();
  } catch (error) {
    reportNativeSessionCaptureFailure(source, sessionId, error);
  }
}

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
    const context = getRuntimeContext();
    const senderAgentId = validateAddress(
      context?.agentId ?? undefined,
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
            ...(receipt.delivery === "queued" ? { note: QUEUED_NOTE } : {}),
            ...(receipt.taskId ? { task_id: receipt.taskId } : {}),
            ...(receipt.outputFile ? { output_file: receipt.outputFile } : {}),
          }),
          status: "success",
        };
      }
      const firstModelOutput = Promise.withResolvers<void>();
      const outputListeners = modelOutputListeners(
        {},
        firstModelOutput.resolve,
      );
      if (
        externalTarget.type === "antigravity" ||
        externalTarget.type === "opencode" ||
        externalTarget.type === "cursor"
      ) {
        const messageOptions = {
          ...outputListeners,
          sessionId: externalTarget.sessionId,
          prompt: args.message,
          parentAgentId: parentScope.agentId,
          cwd: getCurrentWorkingDirectory(),
          signal: args.signal,
        };
        const secrets =
          externalTarget.type === "cursor"
            ? await resolveExternalCodingAgentSecretEnv(parentScope.agentId)
            : {};
        const worker =
          externalTarget.type === "antigravity"
            ? await buildExternalWorkerResumeEnv(
                {
                  parentAgentId: parentScope.agentId,
                  actingUserId: getRuntimeActingUserAttribution(),
                },
                deps.workerEnv,
              )
            : undefined;
        const traceContext = worker && {
          secretValues: Object.values(worker.secretEnv),
          parent_agent_id: parentScope.agentId,
          parent_conversation_id: parentScope.conversationId,
          task_id: getNextTaskId(),
          actingUserId: getRuntimeActingUserAttribution(),
        };
        const receipt = worker
          ? sendAntigravityMessage(
              {
                ...messageOptions,
                traceContext,
                resumeSessionId: externalTarget.sessionId,
                mcpReminder: worker.mcpReminder,
              },
              worker.env,
              worker.secretEnv,
            )
          : externalTarget.type === "cursor"
            ? await sendCursorMessage(
                {
                  ...messageOptions,
                  parentConversationId: parentScope.conversationId,
                },
                { ...process.env, ...secrets },
                secrets,
              )
            : await sendOpenCodeMessage({
                ...messageOptions,
                skillRoots: resolveExternalCodingAgentSkillRoots(
                  messageOptions.cwd,
                  parentScope.agentId,
                  undefined,
                  deps.workerEnv?.env ?? process.env,
                ),
              });
        if (receipt.mode === "steered") {
          return {
            content: JSON.stringify({
              status: "accepted",
              agent_id: args.agent_id,
              delivery:
                externalTarget.type === "antigravity"
                  ? "queued" in receipt && receipt.queued
                    ? "queued"
                    : "session/prompt"
                  : externalTarget.type === "cursor"
                    ? "run/steer"
                    : "session/abort+prompt",
            }),
            status: "success",
          };
        }
        if (!receipt.completion || !receipt.interrupt)
          throw new Error(
            "External coding agent returned an incomplete background-task receipt",
          );
        try {
          const tracked = (
            deps.trackExternalFollowup ?? trackExternalFollowupCompletion
          )({
            taskId: traceContext?.task_id,
            type: externalTarget.type,
            agentId: args.agent_id as string,
            message: args.message,
            parentScope: {
              ...parentScope,
              actingUserId: getRuntimeActingUserAttribution(),
            },
            firstModelOutput: firstModelOutput.promise,
            completion: receipt.completion,
            interrupt: receipt.interrupt,
          });
          return {
            content: JSON.stringify({
              status: "accepted",
              agent_id: args.agent_id,
              delivery: "session/prompt",
              task_id: tracked.taskId,
              output_file: tracked.outputFile,
            }),
            status: "success",
          };
        } catch (error) {
          await receipt.interrupt();
          throw error;
        }
      }
      const cwd = getCurrentWorkingDirectory();
      const owner = readNativeSessionOwner(
        externalTarget.type === "codex" ? "codex" : "claude_code",
        externalTarget.sessionId,
      );
      const skillRoots = resolveExternalCodingAgentSkillRoots(
        cwd,
        parentScope.agentId,
        owner?.agentId === parentScope.agentId
          ? owner.cloudSkillRepositories
          : undefined,
        deps.workerEnv?.env ?? process.env,
        externalTarget.type,
      );
      const worker = await buildExternalWorkerResumeEnv(
        {
          parentAgentId: parentScope.agentId,
          actingUserId: getRuntimeActingUserAttribution(),
        },
        deps.workerEnv,
      );
      const traceContext = {
        secretValues: Object.values(worker.secretEnv),
        parent_agent_id: parentScope.agentId,
        parent_conversation_id: parentScope.conversationId,
        task_id: getNextTaskId(),
        actingUserId: getRuntimeActingUserAttribution(),
      };
      if (externalTarget.type === "codex") {
        let captureReservation: NativeSessionCaptureReservation | undefined;
        let receipt: Awaited<ReturnType<typeof sendCodexMessage>>;
        try {
          receipt = await (deps.sendCodexMessage ?? sendCodexMessage)(
            {
              traceContext,
              openStatusWriter: openExternalResumePersistence(
                parentScope.conversationId,
                args.agent_id as string,
                getRuntimeActingUserAttribution(),
              ),
              scrubText: (text) =>
                scrubSecretsFromString(text, worker.secretEnv),
              threadId: externalTarget.sessionId,
              prompt: args.message,
              parentAgentId: parentScope.agentId,
              cwd,
              skillRoots,
              mcpReminder: worker.mcpReminder,
              signal: args.signal,
              beforeStart: async () => {
                captureReservation = await reserveNativeSessionCapture(
                  "codex",
                  externalTarget.sessionId,
                  {
                    ...parentScope,
                    actingUserId: getRuntimeActingUserAttribution(),
                  },
                );
              },
            },
            { env: worker.env },
          );
        } catch (error) {
          await finishFailedNativeStartCapture(
            captureReservation,
            "codex",
            externalTarget.sessionId,
          );
          throw error;
        }
        if (receipt.mode === "steered") {
          return {
            content: JSON.stringify({
              status: "accepted",
              agent_id: args.agent_id,
              delivery: "turn/steer",
              turn_id: receipt.turnId,
            }),
            status: "success",
          };
        }
        if (!receipt.completion || !receipt.interrupt) {
          throw new Error(
            "Codex turn/start returned an incomplete background-task receipt",
          );
        }
        if (receipt.mode === "continued") {
          const output = receipt.lifecycle?.taskOutput;
          return {
            content: JSON.stringify({
              status: "accepted",
              agent_id: args.agent_id,
              delivery: "turn/start",
              turn_id: receipt.turnId,
              task_id: output?.taskId,
              output_file: output?.outputFile,
            }),
            status: "success",
          };
        }
        const completion = receipt.completion.then((result) =>
          scrubExternalWorkerResult(result, worker.secretEnv),
        );
        let taskReceipt: ReturnType<typeof trackExternalFollowupCompletion>;
        try {
          taskReceipt = (
            deps.trackExternalFollowup ?? trackExternalFollowupCompletion
          )({
            taskId: traceContext.task_id,
            type: "codex",
            lifecycle: receipt.lifecycle,
            agentId: args.agent_id as string,
            message: args.message,
            parentScope: {
              ...parentScope,
              actingUserId: getRuntimeActingUserAttribution(),
            },
            completion,
            interrupt: receipt.interrupt,
            captureReservation,
          });
        } catch (error) {
          await receipt.interrupt().catch(() => undefined);
          finishUntrackedNativeCapture(
            completion,
            captureReservation,
            "codex",
            externalTarget.sessionId,
          );
          throw error;
        }
        return {
          content: JSON.stringify({
            status: "accepted",
            agent_id: args.agent_id,
            delivery: "turn/start",
            turn_id: receipt.turnId,
            task_id: taskReceipt.taskId,
            output_file: taskReceipt.outputFile,
          }),
          status: "success",
        };
      }
      let captureReservation: NativeSessionCaptureReservation | undefined;
      let receipt: Awaited<ReturnType<typeof sendClaudeMessage>>;
      try {
        receipt = await (deps.sendClaudeMessage ?? sendClaudeMessage)(
          {
            traceContext,
            ...outputListeners,
            openStatusWriter: openExternalResumePersistence(
              parentScope.conversationId,
              args.agent_id as string,
              getRuntimeActingUserAttribution(),
            ),
            scrubText: (text) => scrubSecretsFromString(text, worker.secretEnv),
            sessionId: externalTarget.sessionId,
            prompt: args.message,
            parentAgentId: parentScope.agentId,
            cwd,
            skillRoots,
            mcpReminder: worker.mcpReminder,
            signal: args.signal,
            beforeStart: async () => {
              captureReservation = await reserveNativeSessionCapture(
                "claude_code",
                externalTarget.sessionId,
                {
                  ...parentScope,
                  actingUserId: getRuntimeActingUserAttribution(),
                },
              );
            },
          },
          { env: worker.env },
        );
      } catch (error) {
        await finishFailedNativeStartCapture(
          captureReservation,
          "claude_code",
          externalTarget.sessionId,
        );
        throw error;
      }
      if (receipt.mode === "steered") {
        return {
          content: JSON.stringify({
            status: "accepted",
            agent_id: args.agent_id,
            delivery: receipt.queued ? "stream/queued" : "stream/interrupt",
            ...(receipt.queued ? { note: QUEUED_NOTE } : {}),
          }),
          status: "success",
        };
      }
      if (!receipt.completion || !receipt.interrupt) {
        throw new Error(
          "Claude resume returned an incomplete background-task receipt",
        );
      }
      const completion = receipt.completion.then((result) =>
        scrubExternalWorkerResult(result, worker.secretEnv),
      );
      let taskReceipt: ReturnType<typeof trackExternalFollowupCompletion>;
      try {
        taskReceipt = (
          deps.trackExternalFollowup ?? trackExternalFollowupCompletion
        )({
          taskId: traceContext.task_id,
          type: "claude-code",
          sessionPersistsStatus: true,
          agentId: args.agent_id as string,
          message: args.message,
          parentScope: {
            ...parentScope,
            actingUserId: getRuntimeActingUserAttribution(),
          },
          firstModelOutput: firstModelOutput.promise,
          completion,
          interrupt: receipt.interrupt,
          captureReservation,
        });
      } catch (error) {
        await receipt.interrupt().catch(() => undefined);
        finishUntrackedNativeCapture(
          completion,
          captureReservation,
          "claude_code",
          externalTarget.sessionId,
        );
        throw error;
      }
      return {
        content: JSON.stringify({
          status: "accepted",
          agent_id: args.agent_id,
          delivery: "resume/start",
          task_id: taskReceipt.taskId,
          output_file: taskReceipt.outputFile,
        }),
        status: "success",
      };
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
        : resolveParentAddress(context?.executionSettings);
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
    submissionAttempted = true;
    if (!backend.capabilities.environmentRouting) {
      const launcher = resolveLettaCliLauncher(
        buildLocalSendArgs(
          destination,
          buildAgentSendReminder(sender, true) + args.message,
        ),
      );
      (deps.spawnLocal ?? spawnDetached)(launcher.command, launcher.args);
      return {
        content: JSON.stringify({
          status: "spawned",
          conversation_id: destination.conversationId,
        }),
        status: "success",
      };
    }
    const receipt = await (deps.enqueue ?? enqueueConversationMessage)(
      {
        ...destination,
        clientMessageId,
        content: buildAgentSendContent(sender, true, args.message),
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
      submissionAttempted &&
      !(
        error instanceof ApiRequestError &&
        error.status >= 400 &&
        error.status < 500
      ) &&
      !isProvenCloudApiShutdownRejection(error);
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
