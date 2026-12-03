import type { Message } from "@letta-ai/letta-client/resources/agents/messages";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import {
  assistantText,
  type SuperRunWaitDeps,
  waitForAcceptedSuperRun,
} from "@/headless-super-run-wait";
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
  deps: SuperRunWaitDeps & { onMessages?: (messages: Message[]) => void },
  lifecycle?: SubagentLifecycle,
) {
  const timeout = new AbortController();
  lifecycle?.onTerminal(({ status }) => {
    if (status === "timed_out") timeout.abort();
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
  const reply = await waitForAcceptedSuperRun(
    receipt,
    AbortSignal.any([signal, timeout.signal]),
    {
      ...deps,
      messages: readMessages,
      onWake: () => lifecycle?.handle({ type: "woke" }),
      onIdle: lifecycle
        ? (runId, text, count) => {
            if (lifecycle.status === "starting") return false;
            lifecycle.handle({ type: "background_changed", jobs: [], count });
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
        if (current && (deps.onMessages || lifecycle?.status === "starting")) {
          await readMessages(current, readSignal);
        }
      },
    },
  );
  if (!lifecycle) return reply;
  lifecycle.settle({ success: true, report: reply.text });
  return { ...reply, text: lifecycle.assembledReport() };
}
