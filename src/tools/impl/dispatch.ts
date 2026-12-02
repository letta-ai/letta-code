import { formatTaskLaunch } from "./format-task-launch";
import { toLaunchArgs } from "./subagent-tools";
import { launchSubagent } from "./task";

export async function dispatch(
  args: Parameters<typeof launchSubagent>[0] & {
    title?: unknown;
    task?: unknown;
    timeout_seconds?: unknown;
  },
): Promise<ReturnType<typeof formatTaskLaunch>> {
  const {
    timeout_seconds = 120,
    description,
    prompt,
    title = description,
    task = prompt,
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
  if (timeout_seconds !== 120 && timeout_seconds !== 300) {
    return {
      content: "Error: timeout_seconds must be 120 or 300",
      status: "error",
    };
  }
  const launch = toLaunchArgs({
    title,
    task,
    subagent_type,
    fork_context,
    signal,
    toolCallId,
    parentScope,
  });
  if ("error" in launch) {
    return formatTaskLaunch({ success: false, error: launch.error });
  }
  return formatTaskLaunch(
    await launchSubagent(launch.args, undefined, {
      dispatchTimeoutMs: timeout_seconds * 1000,
    }),
  );
}
