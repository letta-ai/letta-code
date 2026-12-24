export function resolveWorkerCompactionMode(
  value = process.env.LETTA_WORKFLOW_COMPACTION_MODE,
) {
  if (
    value === undefined ||
    value === "self_compact_all" ||
    value === "self_compact_sliding_window"
  )
    return value;
  throw new Error(
    "Invalid --worker-compaction-mode or LETTA_WORKFLOW_COMPACTION_MODE. Expected self_compact_all or self_compact_sliding_window.",
  );
}
