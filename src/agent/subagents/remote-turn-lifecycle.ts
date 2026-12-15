import type { Message } from "@letta-ai/letta-client/resources/agents/messages";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import { stopAcceptedListenerConversation } from "@/headless-listener-launch";
import {
  assistantText,
  type SuperRunWaitDeps,
  waitForAcceptedSuperRun,
} from "@/headless-super-run-wait";
import { debugLog } from "@/utils/debug";
import { getErrorMessage } from "@/utils/error";
import type { SubagentLifecycle } from "./lifecycle";

function isModelOutput(message: Message): boolean {
  switch (message.message_type) {
    case "assistant_message":
      return typeof message.content === "string"
        ? message.content.length > 0
        : message.content.some(
            (part) => part.type === "text" && part.text.length > 0,
          );
    case "reasoning_message":
      return Boolean(message.reasoning);
    case "tool_call_message":
    case "approval_request_message":
      return Boolean(message.tool_call);
    default:
      return false;
  }
}

export async function waitForRemoteTurn(
  receipt: EnqueueReceipt,
  signal: AbortSignal,
  deps: SuperRunWaitDeps & {
    onMessages?: (messages: Message[]) => void;
    stopOnTimeout?: (receipt: EnqueueReceipt) => Promise<void>;
  },
  lifecycle?: SubagentLifecycle,
) {
  const timeout = new AbortController();
  let timedOutCleanup: Promise<void> | undefined;
  const stopOnTimeout = deps.stopOnTimeout ?? stopAcceptedListenerConversation;
  lifecycle?.onTerminal(({ status }) => {
    if (status !== "timed_out") return;
    timeout.abort();
    if (receipt.connection_id || deps.stopOnTimeout) {
      timedOutCleanup = stopOnTimeout(receipt).catch((error) => {
        debugLog(
          "subagents",
          `Could not stop timed-out remote conversation ${receipt.conversation_id}: ${getErrorMessage(error)}`,
        );
      });
    }
  });
  const reportModelOutput = (messages: Message[]) => {
    if (lifecycle?.status === "starting" && messages.some(isModelOutput))
      lifecycle.handle({ type: "model_output" });
  };

  const readMessages: SuperRunWaitDeps["messages"] = async (runId, signal) => {
    const messages = await deps.messages(runId, signal);
    reportModelOutput(messages);
    deps.onMessages?.(messages);
    return messages;
  };
  const previousRuns = new Set<string>();
  let reply: Awaited<ReturnType<typeof waitForAcceptedSuperRun>>;
  try {
    reply = await waitForAcceptedSuperRun(
      receipt,
      AbortSignal.any([signal, timeout.signal]),
      {
        ...deps,
        messages: readMessages,
        onWake: () => lifecycle?.handle({ type: "woke" }),
        onIdle: lifecycle
          ? (runId, text, count) => {
              if (lifecycle.status === "starting") return false;
              lifecycle.handle({
                type: "background_changed",
                jobs: [],
                count,
              });
              lifecycle.handle({ type: "turn_ended", turnId: runId, text });
              return true;
            }
          : undefined,
        onReply: (runId, text) => {
          if (text) lifecycle?.recordTurn(text, runId);
        },
        onProgress: async (runIds, readSignal) => {
          const [current, ...prior] = runIds;
          for (const runId of [...prior].reverse()) {
            if (previousRuns.has(runId)) continue;
            const messages = await readMessages(runId, readSignal);
            const text = assistantText(messages);
            if (text) lifecycle?.recordTurn(text, runId);
            previousRuns.add(runId);
          }
          if (
            current &&
            (deps.onMessages || lifecycle?.status === "starting")
          ) {
            await readMessages(current, readSignal);
          }
        },
      },
    );
  } finally {
    await timedOutCleanup;
  }
  if (!lifecycle) return reply;
  lifecycle.settle({
    success: true,
    partial: reply.stopReason === "max_steps",
    report: reply.text,
  });
  return { ...reply, text: lifecycle.assembledReport() };
}
