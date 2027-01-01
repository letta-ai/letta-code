import type { Message } from "@letta-ai/letta-client/resources/agents/messages";
import { updateSubagent } from "@/agent/subagent-state.js";
import type { SubagentResult } from "@/agent/subagents";
import { getBackend } from "@/backend";
import {
  type EnqueueReceipt,
  getEnqueueAgentId,
  getExactSuperRun,
  listEnqueuedRunMessages,
} from "@/backend/api/conversation-enqueue";
import { buildAgentReference } from "@/cli/helpers/app-urls";
import { INTERRUPTED_BY_USER } from "@/constants";
import {
  cancelAcceptedListenerInput,
  stopAcceptedListenerConversation,
} from "@/headless-listener-launch";
import {
  RemoteExecutionStopped,
  readConversationRuntimeStatus,
  type SuperRunWaitDeps,
} from "@/headless-super-run-wait";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { recordTaskEvent } from "@/tools/impl/task-transcript";
import { getErrorMessage } from "@/utils/error";
import { waitForRemoteTurn } from "./remote-turn-lifecycle";
import {
  type ExecutionState,
  processStreamEvent,
  recordToolReturnProgress,
} from "./subagent-stream";

export interface RemoteTurnWaitDeps
  extends Partial<
    Pick<
      SuperRunWaitDeps,
      "exact" | "run" | "pollMs" | "progressMs" | "sleep" | "runtimeStatus"
    >
  > {
  listMessages?: (runId: string, signal: AbortSignal) => Promise<Message[]>;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .join("");
}

function recordRemoteRunProgress(
  messages: Message[],
  state: ExecutionState,
  subagentId: string,
): void {
  const lastStep = messages.findLastIndex(
    ({ message_type }) =>
      message_type === "tool_call_message" ||
      message_type === "approval_request_message" ||
      message_type === "tool_return_message" ||
      message_type === "reasoning_message" ||
      message_type === "assistant_message",
  );
  for (const [index, message] of messages.entries()) {
    if (
      message.message_type === "tool_call_message" ||
      message.message_type === "approval_request_message"
    ) {
      processStreamEvent(
        JSON.stringify({
          type: "message",
          ...message,
          message_type: "tool_call_message",
        }),
        state,
        subagentId,
      );
    } else if (message.message_type === "tool_return_message") {
      recordToolReturnProgress(message, subagentId);
    } else if (message.message_type === "reasoning_message") {
      recordTaskEvent(
        subagentId,
        { type: "reasoning", text: message.reasoning },
        { at: message.date, key: `${message.id}:reasoning` },
      );
    } else if (message.message_type === "user_message") {
      const text = messageText(message.content);
      if (text.includes("<task-notification>")) {
        recordTaskEvent(
          subagentId,
          { type: "notification", text },
          { at: message.date, key: `${message.id}:notification` },
        );
      }
    } else if (
      message.message_type === "assistant_message" &&
      index < lastStep
    ) {
      recordTaskEvent(
        subagentId,
        {
          type: "text",
          text: messageText(message.content),
          phase: "commentary",
        },
        { at: message.date, key: `${message.id}:assistant` },
      );
    }
  }
}

export async function collectRemoteTurnResult(
  receipt: EnqueueReceipt,
  state: ExecutionState,
  subagentId: string,
  signal = new AbortController().signal,
  deps: RemoteTurnWaitDeps = {},
): Promise<SubagentResult> {
  const task = [...backgroundTasks.values()].find(
    (task) => task.subagentId === subagentId,
  );
  let stopConfirmed = false;
  if (task) {
    task.remote = true;
    task.stop = async () => {
      await stopAcceptedListenerConversation(receipt);
      stopConfirmed = true;
    };
  }
  const startedAt = Date.now();
  updateSubagent(subagentId, {
    agentId: receipt.agent_id,
    conversationId: receipt.conversation_id,
    agentURL: buildAgentReference(getEnqueueAgentId(receipt), {
      conversationId: receipt.conversation_id,
    }),
  });
  try {
    const backend = getBackend();
    const listMessages = deps.listMessages ?? listEnqueuedRunMessages;
    const reply = await waitForRemoteTurn(
      receipt,
      signal,
      {
        exact: deps.exact ?? getExactSuperRun,
        runtimeStatus: deps.runtimeStatus ?? readConversationRuntimeStatus,
        run:
          deps.run ??
          ((runId, readSignal) =>
            backend.retrieveRun(runId, { signal: readSignal })),
        messages: listMessages,
        onMessages: (messages) =>
          recordRemoteRunProgress(messages, state, subagentId),
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
        ...(deps.progressMs !== undefined
          ? { progressMs: deps.progressMs }
          : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      },
      task?.lifecycle,
    );
    return {
      agentId: receipt.agent_id ?? "",
      conversationId: receipt.conversation_id,
      report: reply.text,
      ...(reply.stopReason === "max_steps" && { partial: true }),
      success: true,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    let detail = getErrorMessage(error);
    if (signal.aborted) {
      const cancelled =
        stopConfirmed ||
        (await cancelAcceptedListenerInput(receipt).catch(() => false));
      detail = cancelled
        ? INTERRUPTED_BY_USER
        : `${INTERRUPTED_BY_USER} (could not confirm cancellation of remote Super Run ${receipt.super_run_id})`;
    }
    task?.lifecycle?.settle({
      success: false,
      report: "",
      error: detail,
      stopped: signal.aborted || error instanceof RemoteExecutionStopped,
    });
    return {
      agentId: receipt.agent_id ?? "",
      conversationId: receipt.conversation_id,
      report: task?.lifecycle?.assembledReport() ?? "",
      success: false,
      error:
        task?.lifecycle?.outcome?.status === "timed_out" ? undefined : detail,
      durationMs: Date.now() - startedAt,
    };
  }
}
