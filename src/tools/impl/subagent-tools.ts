import AgentSchema from "@/tools/schemas/Agent.json";
import HandoffSchema from "@/tools/schemas/Handoff.json";
import {
  EXTERNAL_CODING_AGENT_TYPES,
  isExternalCodingAgentType,
} from "./external-coding-agent";
import { formatTaskLaunch, launchSubagent } from "./task";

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
  if (!isExternalCodingAgentType(harness)) {
    return formatTaskLaunch({
      success: false,
      error: `Handoff requires an external harness. Use one of: ${EXTERNAL_CODING_AGENT_TYPES.join(", ")}`,
    });
  }
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    return formatTaskLaunch({ success: false, error: "prompt is required" });
  }
  return formatTaskLaunch(await launchSubagent({ ...args, harness }));
}
