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
import { TASK_HARNESSES } from "./task-agent-selection";

type LaunchArgs = Parameters<typeof launchSubagent>[0];
type SubagentToolArgs = Omit<LaunchArgs, "description" | "prompt"> & {
  title?: unknown;
  task?: unknown;
};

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
): { args: LaunchArgs } | { error: string } {
  const { title, task, ...rest } = args;
  if (typeof title !== "string" || !title.trim()) {
    return { error: "title is required" };
  }
  const trimmedTitle = title.trim();
  if (trimmedTitle.length > SUBAGENT_TITLE_CHARACTER_LIMIT) {
    return {
      error: `title is ${trimmedTitle.length} characters; the limit is ${SUBAGENT_TITLE_CHARACTER_LIMIT}. Use a short task title and put details in task.`,
    };
  }
  if (task !== undefined && typeof task !== "string") {
    return { error: "task must be a string" };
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

export async function handoff(args: SubagentToolArgs) {
  const invalid = invalidArgument(args, HandoffSchema.properties);
  if (invalid) {
    return formatTaskLaunch({
      success: false,
      error: `Unsupported Handoff argument: ${invalid}`,
    });
  }
  const harness = typeof args.harness === "string" ? args.harness.trim() : "";
  const externalOnly = isExternalAgentHarnessOnly();
  const choices = externalOnly ? EXTERNAL_CODING_AGENT_TYPES : TASK_HARNESSES;
  if (!choices.some((choice) => choice === harness)) {
    return formatTaskLaunch({
      success: false,
      error: `Handoff requires ${externalOnly ? "an external" : "a supported"} harness. Use one of: ${choices.join(", ")}`,
    });
  }
  const launch = toLaunchArgs(args);
  if ("error" in launch) {
    return formatTaskLaunch({ success: false, error: launch.error });
  }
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
