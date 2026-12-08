import { getCurrentAgentId } from "@/agent/context";
import { resolveEffectiveAgentId } from "@/agent/subagents/ephemeral-subagent";
import AgentSchema from "@/tools/schemas/Agent.json";
import HandoffSchema from "@/tools/schemas/Handoff.json";
import { isExternalAgentHarnessOnly } from "@/tools/subagent-tool-policy";
import { getErrorMessage } from "@/utils/error";
import { EXTERNAL_CODING_AGENT_TYPES } from "./external-coding-agent";
import { formatTaskLaunch } from "./format-task-launch";
import { collectForwardedSkills } from "./forwarded-skills";
import { launchSubagent } from "./task";
import { shouldForkTaskContext, TASK_HARNESSES } from "./task-agent-selection";

type LaunchArgs = Parameters<typeof launchSubagent>[0];
type SubagentToolArgs = Omit<LaunchArgs, "description" | "prompt"> & {
  title?: unknown;
  task?: unknown;
};

type HandoffArgs = SubagentToolArgs & {
  skills?: unknown;
  missing_context?: unknown;
  start_fresh?: unknown;
};

const HANDOFF_CONTEXT_LIMIT = 1_000;
export const SUBAGENT_TITLE_CHARACTER_LIMIT = 100;

function invalidArgument(
  args: SubagentToolArgs,
  properties: Record<string, unknown>,
): string | undefined {
  return Object.keys(args).find(
    (key) =>
      key !== "signal" &&
      key !== "toolCallId" &&
      key !== "parentScope" &&
      !Object.hasOwn(properties, key),
  );
}

function toLaunchArgs(
  args: SubagentToolArgs,
  field: "task" | "missing_context" = "task",
): { args: LaunchArgs } | { error: string } {
  const { title, task, ...rest } = args;
  if (typeof title !== "string" || !title.trim()) {
    return { error: "title is required" };
  }
  const trimmedTitle = title.trim();
  if (trimmedTitle.length > SUBAGENT_TITLE_CHARACTER_LIMIT) {
    const hint =
      field === "task"
        ? "Use a short task title and put details in task."
        : "Name only the work this worker owns.";
    return {
      error: `title is ${trimmedTitle.length} characters; the limit is ${SUBAGENT_TITLE_CHARACTER_LIMIT}. ${hint}`,
    };
  }
  if (task !== undefined && typeof task !== "string") {
    return { error: `${field} must be a string` };
  }
  return { args: { ...rest, description: trimmedTitle, prompt: task } };
}

export async function agent(args: SubagentToolArgs) {
  const invalid = invalidArgument(args, AgentSchema.properties);
  if (invalid) {
    return formatTaskLaunch({
      success: false,
      error: `Unsupported Agent argument: ${invalid}`,
    });
  }
  const launch = toLaunchArgs(args);
  if ("error" in launch) {
    return formatTaskLaunch({ success: false, error: launch.error });
  }
  return formatTaskLaunch(
    await launchSubagent(launch.args, undefined, { localAgent: true }),
  );
}

export function parseHandoffArgs(
  args: HandoffArgs,
): { args: LaunchArgs } | { error: string } {
  const { task, fork_context = shouldForkTaskContext(args), ...current } = args;
  const invalid = invalidArgument(current, HandoffSchema.properties);
  if (invalid) return { error: `Unsupported Handoff argument: ${invalid}` };
  const { missing_context = task, start_fresh, skills, ...rest } = current;
  if (start_fresh !== undefined && typeof start_fresh !== "boolean") {
    return { error: "start_fresh must be a boolean" };
  }
  const harness = typeof args.harness === "string" ? args.harness.trim() : "";
  const externalOnly = isExternalAgentHarnessOnly();
  const choices = externalOnly ? EXTERNAL_CODING_AGENT_TYPES : TASK_HARNESSES;
  if (!choices.some((choice) => choice === harness)) {
    return {
      error: `Handoff requires ${externalOnly ? "an external" : "a supported"} harness. Use one of: ${choices.join(", ")}`,
    };
  }
  const forked = start_fresh === undefined ? fork_context : !start_fresh;
  const launch = toLaunchArgs(
    { ...rest, harness, task: missing_context, fork_context: forked },
    "missing_context",
  );
  if ("error" in launch) return launch;
  const { description, prompt } = launch.args;
  if (!forked && !prompt?.trim()) {
    return { error: "missing_context is required when start_fresh is true." };
  }
  const missingContextLen = forked && prompt ? Array.from(prompt).length : 0;
  if (missingContextLen > HANDOFF_CONTEXT_LIMIT) {
    return {
      error: `missing_context is ${missingContextLen} characters (limit: 1,000). The forked worker already has this conversation. Either omit missing_context completely or cut it to 1 or 2 short sentences (under 500 characters) naming only what is not in this thread.`,
    };
  }
  launch.args.prompt = prompt?.trim()
    ? `${description}\n\n${prompt}`
    : description;
  return launch;
}

export async function handoff(args: HandoffArgs) {
  const launch = parseHandoffArgs(args);
  if ("error" in launch) {
    return formatTaskLaunch({ success: false, error: launch.error });
  }
  const { harness } = launch.args;
  let forwardedSkills: Awaited<ReturnType<typeof collectForwardedSkills>>;
  if (args.skills !== undefined) {
    if (harness === "letta")
      return formatTaskLaunch({
        success: false,
        error: "skills is not available with the letta harness",
      });
    try {
      forwardedSkills = await collectForwardedSkills(
        args.skills,
        resolveEffectiveAgentId(
          args.parentScope?.agentId ?? getCurrentAgentId(),
        ),
      );
    } catch (error) {
      return formatTaskLaunch({
        success: false,
        error: getErrorMessage(error),
      });
    }
  }
  return formatTaskLaunch(
    await launchSubagent({ ...launch.args, harness, forwardedSkills }, undefined, {
      handoff: true,
    }),
  );
}
