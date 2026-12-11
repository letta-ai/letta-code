import { computeDiffPreviews } from "@/helpers/diff-preview";
import { writeWireMessage } from "@/stream-json-writer";
import type {
  RequestScriptApproval,
  ScriptApprovalRequest,
  ScriptApprovalResult,
} from "@/tools/script-approval";
import type { ControlRequest } from "@/types/protocol";

export async function permissionRequest({
  toolName,
  toolCallId,
  input,
}: ScriptApprovalRequest): Promise<ControlRequest> {
  const diffs = await computeDiffPreviews(toolName, input);
  return {
    type: "control_request",
    request_id: `perm-${toolCallId}`,
    request: {
      subtype: "can_use_tool",
      tool_name: toolName,
      input,
      tool_call_id: toolCallId,
      permission_suggestions: [],
      blocked_path: null,
      ...(diffs.length ? { diffs } : {}),
    },
  };
}

export function createHeadlessScriptApprovals() {
  const pending = new Map<string, (decision: ScriptApprovalResult) => void>();
  let closed = false;
  const request: RequestScriptApproval = async (args) => {
    const message = await permissionRequest(args);
    const signal = args.signal;
    if (closed || signal?.aborted)
      return { decision: "deny", reason: "Approval session closed." };
    return new Promise((resolve) => {
      const cancel = () =>
        settle({ decision: "deny", reason: "Approval cancelled." });
      const settle = (result: ScriptApprovalResult) => {
        pending.delete(message.request_id);
        signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      pending.set(message.request_id, settle);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        writeWireMessage(message);
      } catch (error) {
        settle({ decision: "deny", reason: String(error) });
      }
    });
  };
  return {
    request,
    receive(
      message: {
        type?: string;
        response?: {
          request_id?: string;
          response?: {
            behavior?: string;
            updatedInput?: Record<string, unknown>;
            message?: string;
          };
        };
      } | null,
    ) {
      if (message?.type !== "control_response") return false;
      const settle = pending.get(message.response?.request_id ?? "");
      if (!settle) return false;
      const response = message.response?.response;
      settle(
        response?.behavior === "allow"
          ? { decision: "allow", updatedInput: response.updatedInput }
          : { decision: "deny", reason: response?.message },
      );
      return true;
    },
    close() {
      closed = true;
      for (const settle of pending.values())
        settle({ decision: "deny", reason: "stdin closed" });
    },
  };
}
