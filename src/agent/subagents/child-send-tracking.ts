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
  RemoteExecutionStopped,
  readConversationRuntimeStatus,
  type SuperRunWaitDeps,
} from "@/headless-super-run-wait";
import { getErrorMessage } from "@/utils/error";
import { addToMessageQueue } from "@/utils/message-queue-bridge";
import {
  resolveNotificationScope,
  taskNotificationMessage,
} from "@/utils/task-notifications";
import {
  SubagentLifecycle,
  type SubagentLifecycleOptions,
  type SubagentRowStatus,
} from "./lifecycle";
import { waitForRemoteTurn } from "./remote-turn-lifecycle";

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
  waitDeps?: SuperRunWaitDeps;
}

function followupLifecycle(
  options: SubagentLifecycleOptions,
  update?: TrackChildSendInput["persistRun"],
) {
  return new SubagentLifecycle({
    ...options,
    openStatusWriter: (initial) => {
      update?.({ status: initial });
      return (status, report) => update?.({ status, report });
    },
  });
}

function waitForChildRun(
  receipt: EnqueueReceipt,
  signal: AbortSignal,
  lifecycle: SubagentLifecycle,
  deps?: SuperRunWaitDeps,
) {
  return waitForRemoteTurn(
    receipt,
    signal,
    deps ?? {
      exact: getExactSuperRun,
      run: (runId, readSignal) =>
        getBackend().retrieveRun(runId, { signal: readSignal }),
      messages: listEnqueuedRunMessages,
      runtimeStatus: readConversationRuntimeStatus,
    },
    lifecycle,
  );
}

export function trackPersistedChildSend(
  receipt: EnqueueReceipt,
  writer: NonNullable<ReturnType<typeof resumeSubagentWriter>>,
): void {
  void writer.found.then(async (found) => {
    if (!found) return;
    const lifecycle = followupLifecycle(
      { taskId: receipt.super_run_id, description: "Child conversation" },
      writer.update,
    );
    try {
      await waitForChildRun(receipt, new AbortController().signal, lifecycle);
    } catch (error) {
      lifecycle.settle({
        success: false,
        report: "",
        error: getErrorMessage(error),
        stopped: error instanceof RemoteExecutionStopped,
      });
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
    // An agentless conversation may report neither agent nor parent agent.
    agentURL:
      receipt.agent_id || receipt.parent_agent_id
        ? buildAgentReference(getEnqueueAgentId(receipt), {
            conversationId: receipt.conversation_id,
          })
        : null,
  });

  const scope = resolveNotificationScope(parentScope);
  const lifecycle = followupLifecycle(
    {
      taskId: subagentId,
      description: child.name,
      onActive: () => updateSubagent(subagentId, { hasModelOutput: true }),
      deliver: (notification) =>
        addToMessageQueue({
          kind: "task_notification",
          ...scope,
          ...taskNotificationMessage(notification),
        }),
    },
    input.persistRun,
  );
  lifecycle.onTerminal((outcome) => {
    completeSubagent(
      subagentId,
      { success: outcome.status === "completed", error: outcome.error },
      undefined,
      lifecycle.assembledReport(),
    );
    lifecycle.deliverTerminal();
  });

  const signal = input.signal ?? new AbortController().signal;
  void waitForChildRun(receipt, signal, lifecycle, input.waitDeps).catch(
    (error) => {
      lifecycle.settle({
        success: false,
        report: "",
        error: getErrorMessage(error),
        stopped: signal.aborted || error instanceof RemoteExecutionStopped,
      });
    },
  );

  return subagentId;
}
