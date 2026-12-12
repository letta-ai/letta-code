export interface ScriptApprovalRequest {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ScriptApprovalResult {
  decision: "allow" | "deny";
  reason?: string;
  updatedInput?: Record<string, unknown> | null;
}

export type RequestScriptApproval = (
  request: ScriptApprovalRequest,
) => Promise<ScriptApprovalResult>;
