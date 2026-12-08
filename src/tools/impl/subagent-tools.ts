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

function invalidArgument(
  args: LaunchArgs,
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

export async function agent(args: LaunchArgs) {
  const invalid = invalidArgument(args, AgentSchema.properties);
  if (invalid) {
    return formatTaskLaunch({
      success: false,
      error: `Unsupported Agent argument: ${invalid}`,
    });
  }
  if (args.prompt !== undefined && typeof args.prompt !== "string") {
    return formatTaskLaunch({
      success: false,
      error: "prompt must be a string",
    });
  }
  return formatTaskLaunch(
    await launchSubagent(args, undefined, { localAgent: true }),
  );
}

export async function handoff(args: LaunchArgs) {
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
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    return formatTaskLaunch({ success: false, error: "prompt is required" });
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
    await launchSubagent({ ...args, harness, forwardedSkills }, undefined, {
      handoff: true,
    }),
  );
}
