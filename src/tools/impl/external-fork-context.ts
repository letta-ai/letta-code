import { getConversationId } from "@/agent/context";
import { type Backend, getBackend } from "@/backend";

export async function prependParentContext(params: {
  prompt: string;
  parentAgentId: string;
  parentConversationId: string;
  signal?: AbortSignal;
  backend?: Pick<Backend, "getConversationForkContext">;
}): Promise<{ prompt: string } | { error: string }> {
  const backend = params.backend ?? getBackend();
  let history: string | null;
  params.signal?.throwIfAborted();
  try {
    history = await backend.getConversationForkContext(
      params.parentConversationId,
      {
        agentId: params.parentAgentId,
        conversationOnly: true,
        includeToolSummaries: true,
        maxTotalChars: 20_000,
        signal: params.signal,
      },
    );
  } catch (error) {
    params.signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Failed to read the parent conversation: ${message}` };
  }
  params.signal?.throwIfAborted();
  if (!history) return { prompt: params.prompt };

  return {
    prompt: [
      "The following JSONL is a read-only excerpt of the parent's conversation. The task after the history block tells you what to do now. Use the history as the source for everything else. If the task conflicts with what people said in the history, follow what people said in the history. Do not resume unrelated work from the history.",
      "The history includes recent conversation messages, compact one-line summaries of the parent's tool calls, and a summary when available, up to 20,000 characters. It omits raw tool output.",
      `For earlier messages or raw tool logs, search with \`letta messages search --query "<words>" --agent ${params.parentAgentId} --conversation ${params.parentConversationId}\`, or page back with \`letta messages list --agent ${params.parentAgentId} --conversation ${params.parentConversationId}\`.`,
      history,
      "",
      "Task:",
      params.prompt,
    ].join("\n"),
  };
}

export function withReportBackInstruction(
  prompt: string,
  parentConversationId: string | undefined,
): string {
  if (!parentConversationId) return prompt;
  return [
    prompt,
    "",
    "Your final message is delivered to the parent when your turn ends, and the parent can follow up in this session. When you hit a blocker, need a decision, or have opened a PR and are waiting on CI or review, end your turn and report it concisely.",
  ].join("\n");
}

export async function prepareExternalWorkerPrompt(params: {
  prompt: string;
  forkContext: boolean;
  parentAgentId: string;
  parentConversationId?: string;
  signal?: AbortSignal;
}): Promise<{ prompt: string } | { error: string }> {
  const parentConversationId =
    params.parentConversationId ??
    getConversationId() ??
    (params.forkContext ? "default" : undefined);
  const prompt = withReportBackInstruction(params.prompt, parentConversationId);
  if (!params.forkContext || !parentConversationId) return { prompt };
  return prependParentContext({
    prompt,
    parentAgentId: params.parentAgentId,
    parentConversationId,
    signal: params.signal,
  });
}
