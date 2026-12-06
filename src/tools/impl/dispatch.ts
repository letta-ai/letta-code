import { formatTaskLaunch } from "./format-task-launch";
import { launchSubagent } from "./task";

export async function dispatch(
  args: Parameters<typeof launchSubagent>[0] & { timeout_seconds?: unknown },
): Promise<string | { content: string; status: "error" }> {
  const {
    timeout_seconds = 120,
    description,
    prompt,
    subagent_type,
    fork_context,
    signal,
    toolCallId,
    parentScope,
    ...unknown
  } = args;
  if (Object.keys(unknown).length > 0) {
    return { content: "Error: unsupported Dispatch argument", status: "error" };
  }
  if (prompt !== undefined && typeof prompt !== "string") {
    return { content: "Error: prompt must be a string", status: "error" };
  }
  if (timeout_seconds !== 120 && timeout_seconds !== 300) {
    return {
      content: "Error: timeout_seconds must be 120 or 300",
      status: "error",
    };
  }
  return formatTaskLaunch(
    await launchSubagent(
      {
        description,
        prompt,
        subagent_type,
        fork_context,
        signal,
        toolCallId,
        parentScope,
      },
      undefined,
      { dispatchTimeoutMs: timeout_seconds * 1000 },
    ),
  );
}
