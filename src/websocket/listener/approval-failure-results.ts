import type {
  ApprovalDecision,
  ApprovalResult,
} from "@/agent/approval-execution";

function denialResult(
  decision: Extract<ApprovalDecision, { type: "deny" }>,
): ApprovalResult {
  return {
    type: "approval",
    tool_call_id: decision.approval.toolCallId,
    approve: false,
    reason: decision.reason,
  };
}

export function approvalFailureResults(
  decisions: ApprovalDecision[],
  error: unknown,
): ApprovalResult[] {
  const partial =
    error && typeof error === "object"
      ? (("results" in error && Array.isArray(error.results)
          ? error.results
          : "partialResults" in error && Array.isArray(error.partialResults)
            ? error.partialResults
            : []) as ApprovalResult[])
      : [];
  const partialById = new Map(
    partial
      .filter((result) => result && typeof result.tool_call_id === "string")
      .map((result) => [result.tool_call_id, result]),
  );
  return decisions.flatMap((decision) => {
    const completed = partialById.get(decision.approval.toolCallId);
    if (completed) return [completed];
    return decision.type === "deny" ? [denialResult(decision)] : [];
  });
}
