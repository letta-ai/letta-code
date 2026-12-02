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
  readConversationRuntimeStatus,
  type SuperRunWaitDeps,
  waitForAcceptedSuperRun,
} from "@/headless-super-run-wait";
import { backgroundTasks } from "@/tools/impl/process_manager";
import { recordTaskEvent } from "@/tools/impl/task-transcript";
import { getErrorMessage } from "@/utils/error";
import {
  type ExecutionState,
  processStreamEvent,
  recordToolReturnProgress,
} from "./subagent-stream";
import {
  hasSubagentTurnNotifications,
  notifySubagentTurnEnd,
} from "./turn-notifications";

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
  for (const message of messages) {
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
    } else if (message.message_type === "assistant_message") {
      recordTaskEvent(
        subagentId,
        { type: "text", text: messageText(message.content) },
        { at: message.date, key: `${message.id}:assistant` },
      );
    }
  }
}

export function turnEndsBeforeWakeups(
  runIds: string[],
  runMessages: Map<string, Message[]>,
): Array<{ key: string; text: string }> {
  const seen = new Set<string>();
  const turnEnds: Array<{ key: string; text: string }> = [];
  let last: { key: string; text: string } | undefined;
  for (const runId of [...runIds].reverse()) {
    for (const message of runMessages.get(runId) ?? []) {
      const key = `${message.id}:${message.message_type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (message.message_type === "assistant_message") {
        const text = messageText(message.content);
        if (text.trim()) last = { key, text };
      } else if (
        message.message_type === "user_message" &&
        messageText(message.content).includes("<task-notification>")
      ) {
        if (last) turnEnds.push(last);
        last = undefined;
      }
    }
  }
  return turnEnds;
}

export function reportAcrossWakeups(
  finalText: string,
  runIds: string[],
  runMessages: Map<string, Message[]>,
): string {
  const earlier = turnEndsBeforeWakeups(runIds, runMessages)
    .map((turn) => turn.text)
    .filter((text) => text.trim() !== finalText.trim());
  return [...earlier, finalText].join("\n\n");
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
    agentId: receipt.agent_id ?? undefined,
    conversationId: receipt.conversation_id,
    agentURL: buildAgentReference(getEnqueueAgentId(receipt), {
      conversationId: receipt.conversation_id,
    }),
  });
  try {
    const backend = getBackend();
    const listMessages = deps.listMessages ?? listEnqueuedRunMessages;
    const finishedRuns = new Set<string>();
    const runMessages = new Map<string, Message[]>();
    const notifies = hasSubagentTurnNotifications(subagentId);
    const reportedTurnEnds = new Set<string>();
    const reportTurnEnds = (runIds: string[]) => {
      if (!notifies) return;
      for (const turn of turnEndsBeforeWakeups(runIds, runMessages)) {
        if (reportedTurnEnds.has(turn.key)) continue;
        reportedTurnEnds.add(turn.key);
        notifySubagentTurnEnd(subagentId, { text: turn.text });
      }
    };
    const reply = await waitForAcceptedSuperRun(receipt, signal, {
      exact: deps.exact ?? getExactSuperRun,
      runtimeStatus: deps.runtimeStatus ?? readConversationRuntimeStatus,
      ...(notifies
        ? {
            onIdle: (text: string, waitingOn: string[]) =>
              void notifySubagentTurnEnd(subagentId, { text, waitingOn }),
          }
        : {}),
      run:
        deps.run ??
        ((runId, readSignal) =>
          backend.retrieveRun(runId, { signal: readSignal })),
      messages: async (runId, readSignal) => {
        const messages = await listMessages(runId, readSignal);
        runMessages.set(runId, messages);
        recordRemoteRunProgress(messages, state, subagentId);
        return messages;
      },
      onProgress: async (runIds, readSignal) => {
        const [newest] = runIds;
        for (const runId of [...runIds].reverse()) {
          if (finishedRuns.has(runId)) continue;
          const messages = await listMessages(runId, readSignal);
          runMessages.set(runId, messages);
          recordRemoteRunProgress(messages, state, subagentId);
          if (runId !== newest) finishedRuns.add(runId);
        }
        reportTurnEnds(runIds);
      },
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      ...(deps.progressMs !== undefined ? { progressMs: deps.progressMs } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    return {
      agentId: receipt.agent_id ?? "",
      conversationId: receipt.conversation_id,
      report: notifies
        ? reply.text
        : reportAcrossWakeups(reply.text, reply.runIds, runMessages),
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
    return {
      agentId: receipt.agent_id ?? "",
      conversationId: receipt.conversation_id,
      report: "",
      success: false,
      error: detail,
      durationMs: Date.now() - startedAt,
    };
  }
}
