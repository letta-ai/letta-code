import {
  completeSubagent,
  generateSubagentId,
  registerSubagent,
  updateSubagent,
} from "@/agent/subagent-state";
import { type Backend, getBackend } from "@/backend";
import type { EnqueueReceipt } from "@/backend/api/conversation-enqueue";
import {
  getEnqueueAgentId,
  getExactSuperRun,
  listEnqueuedRunMessages,
} from "@/backend/api/conversation-enqueue";
import type { resumeSubagentWriter } from "@/backend/api/subagents";
import { buildAgentReference } from "@/cli/helpers/app-urls";
import {
  readConversationRuntimeStatus,
  waitForAcceptedSuperRun,
} from "@/headless-super-run-wait";
import { getErrorMessage } from "@/utils/error";
import { SubagentLifecycle, type SubagentRowStatus } from "./lifecycle";
import { createRemoteIdleNotifier } from "./remote-turn-wait";

export interface ChildSubagentIdentity {
  name: string;
  type: string;
}

function readTag(tags: unknown, prefix: string): string | undefined {
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) {
    if (typeof tag === "string" && tag.startsWith(prefix)) {
      return tag.slice(prefix.length);
    }
  }
  return undefined;
}

export async function resolveChildSubagent(
  backend: Pick<Backend, "retrieveAgent">,
  agentId: string,
  parentAgentId: string,
): Promise<ChildSubagentIdentity | null> {
  try {
    const agent = await backend.retrieveAgent(agentId, {
      include: ["agent.tags"],
    });
    if (readTag(agent.tags, "parent:") !== parentAgentId) return null;
    return {
      name: agent.name,
      type: readTag(agent.tags, "type:") ?? "general-purpose",
    };
  } catch {
    return null;
  }
}

export interface TrackChildSendInput {
  receipt: EnqueueReceipt;
  child: ChildSubagentIdentity;
  persistRun?: (change: { status: SubagentRowStatus; report?: string }) => void;
  prompt: string;
  parentScope: { agentId: string; conversationId: string };
  signal?: AbortSignal;
  waitForRun?: (
    receipt: EnqueueReceipt,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

function isChildModelOutput(
  message: Awaited<ReturnType<typeof listEnqueuedRunMessages>>[number],
): boolean {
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

function followupLifecycle(
  taskId: string,
  update?: TrackChildSendInput["persistRun"],
) {
  return new SubagentLifecycle({
    taskId,
    description: "Child conversation",
    openStatusWriter: (initial) => {
      update?.({ status: initial });
      return (status, report) => update?.({ status, report });
    },
  });
}

function waitForChildRun(
  receipt: EnqueueReceipt,
  signal: AbortSignal,
  onIdle: (text: string, count: number) => void,
  lifecycle: SubagentLifecycle,
) {
  const backend = getBackend();
  return waitForAcceptedSuperRun(receipt, signal, {
    exact: getExactSuperRun,
    run: (runId, readSignal) =>
      backend.retrieveRun(runId, { signal: readSignal }),
    messages: listEnqueuedRunMessages,
    runtimeStatus: readConversationRuntimeStatus,
    onIdle,
    onProgress: async ([runId], readSignal) => {
      if (!runId || lifecycle.status !== "starting") return;
      const messages = await listEnqueuedRunMessages(runId, readSignal);
      if (messages.some(isChildModelOutput))
        lifecycle.handle({ type: "model_output" });
    },
  });
}

export function trackPersistedChildSend(
  receipt: EnqueueReceipt,
  writer: NonNullable<ReturnType<typeof resumeSubagentWriter>>,
): void {
  void writer.found.then(async (found) => {
    if (!found) return;
    const lifecycle = followupLifecycle(receipt.super_run_id, writer.update);
    try {
      const reply = await waitForChildRun(
        receipt,
        new AbortController().signal,
        () => undefined,
        lifecycle,
      );
      lifecycle.settle({ success: true, report: reply.text });
    } catch (error) {
      lifecycle.handle({ type: "error", error: getErrorMessage(error) });
    }
  });
}

export function trackChildSend(input: TrackChildSendInput): string {
  const { receipt, child, parentScope } = input;
  const subagentId = generateSubagentId();
  registerSubagent(
    subagentId,
    child.type,
    child.name,
    undefined,
    true,
    false,
    parentScope,
    input.prompt,
    false,
  );
  updateSubagent(subagentId, {
    agentId: receipt.agent_id ?? undefined,
    conversationId: receipt.conversation_id,
    superRunId: receipt.super_run_id,
    agentURL: buildAgentReference(getEnqueueAgentId(receipt), {
      conversationId: receipt.conversation_id,
    }),
  });

  const lifecycle = followupLifecycle(subagentId, input.persistRun);
  const onIdle = createRemoteIdleNotifier(subagentId, parentScope);
  void (
    input.waitForRun ??
    ((receipt, signal) => waitForChildRun(receipt, signal, onIdle, lifecycle))
  )(receipt, input.signal ?? new AbortController().signal).then(
    (reply) => {
      const report =
        typeof reply === "object" &&
        reply !== null &&
        "text" in reply &&
        typeof reply.text === "string"
          ? reply.text
          : undefined;
      lifecycle.settle({ success: true, report: report ?? "" });
      completeSubagent(subagentId, { success: true });
    },
    (error) => {
      lifecycle.handle({ type: "error", error: getErrorMessage(error) });
      completeSubagent(subagentId, {
        success: false,
        error: getErrorMessage(error),
      });
    },
  );

  return subagentId;
}
