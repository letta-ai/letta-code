import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { ApprovalRequest } from "@/cli/helpers/stream-processor";
import type {
  RequestScriptApproval,
  ScriptApprovalResult,
} from "@/tools/script-approval";

function approvalQueue() {
  let active = false;
  const pending = new Map<
    string,
    {
      approval: ApprovalRequest;
      answer(result: ScriptApprovalResult): void;
    }
  >();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const request: RequestScriptApproval = async ({
    toolCallId,
    toolName,
    input,
    signal,
  }) => {
    if (!active || signal?.aborted)
      return { decision: "deny", reason: "Approval session closed." };
    return new Promise((resolve) => {
      const cancel = () =>
        answer({ decision: "deny", reason: "Approval cancelled." });
      const answer = (result: ScriptApprovalResult) => {
        signal?.removeEventListener("abort", cancel);
        pending.delete(toolCallId);
        changed();
        resolve(result);
      };
      pending.set(toolCallId, {
        approval: { toolCallId, toolName, toolArgs: JSON.stringify(input) },
        answer,
      });
      signal?.addEventListener("abort", cancel, { once: true });
      changed();
    });
  };
  return {
    request,
    current: () => pending.values().next().value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open() {
      active = true;
      return () => {
        active = false;
        for (const entry of pending.values())
          entry.answer({
            decision: "deny",
            reason: "Approval session closed.",
          });
      };
    },
  };
}

export function useScriptApproval(agentId: string, conversationId: string) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each conversation owns its pending requests.
  const queue = useMemo(approvalQueue, [agentId, conversationId]);
  useEffect(() => queue.open(), [queue]);
  const pending = useSyncExternalStore(queue.subscribe, queue.current);
  return { request: queue.request, pending };
}
