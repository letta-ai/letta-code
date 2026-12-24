export type SelfCompactionMode =
  | "self_compact_all"
  | "self_compact_sliding_window";

export function resolveCompactionMode(
  scope: "agent" | "worker",
  flag?: string,
): SelfCompactionMode | undefined {
  const worker = scope === "worker";
  const value =
    flag ??
    (worker
      ? process.env.LETTA_WORKFLOW_COMPACTION_MODE
      : process.env.LETTA_COMPACTION_MODE);
  if (
    value === undefined ||
    value === "self_compact_all" ||
    value === "self_compact_sliding_window"
  )
    return value;
  const option = worker
    ? "--worker-compaction-mode or LETTA_WORKFLOW_COMPACTION_MODE"
    : "--compaction-mode or LETTA_COMPACTION_MODE";
  throw new Error(
    `Invalid ${option}. Expected self_compact_all or self_compact_sliding_window.`,
  );
}
