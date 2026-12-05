import { getBackend } from "@/backend";
import { experimentManager } from "@/experiments/manager";
import { getRuntimeSessionSource } from "@/runtime-context";
import MonitorCloudDescription from "./descriptions/MonitorCloud.md";
import { resolveSubagentComputer } from "./impl/subagent-computer";
import type { JsonSchema } from "./model-facing-tool";
import HandoffSchema from "./schemas/Handoff.json";
import MonitorCloudSchema from "./schemas/MonitorCloud.json";
import { isExternalAgentHarnessOnly } from "./subagent-tool-policy";

export function stripRoutingFromHandoffSchema(schema: JsonSchema): JsonSchema {
  const properties = schema.properties;
  if (!properties || !Object.hasOwn(properties, "computer")) {
    return schema;
  }
  const { computer: _computer, cloud: _cloud, ...rest } = properties;
  return { ...schema, properties: rest };
}

function stripLettaFromHandoffSchema(schema: typeof HandoffSchema) {
  const { properties } = schema;
  const { harness } = properties;
  return {
    ...schema,
    properties: {
      ...properties,
      harness: {
        ...harness,
        enum: harness.enum.filter((value) => value !== "letta"),
      },
    },
  };
}

export function buildHandoffSchema(env: NodeJS.ProcessEnv = process.env) {
  const schema = isExternalAgentHarnessOnly(env)
    ? stripLettaFromHandoffSchema(HandoffSchema)
    : HandoffSchema;
  const placement = {
    requested: undefined,
    subagentType: "general-purpose",
    config: { fork: false, launchProfile: "default" as const },
    env,
    handoff: true,
  };
  const { computer } = resolveSubagentComputer(placement);
  if (!computer) return schema;

  const destination =
    computer.toLowerCase() === "cloud"
      ? "a fresh Cloud sandbox"
      : `the connected computer ${JSON.stringify(computer)}`;
  const local = resolveSubagentComputer({ ...placement, requested: "local" });
  const localHint = local.computer
    ? `Local handoffs are redirected to ${destination}.`
    : 'Use "local" for this machine.';

  return {
    ...schema,
    properties: {
      ...schema.properties,
      computer: {
        ...schema.properties.computer,
        description: `Defaults to ${destination}. ${localHint} Choose a connected computer name or ID, or "cloud" for a fresh sandbox. Other machines cannot access this machine's files.`,
      },
    },
  };
}

export async function resolveBackendSpecificToolAssets(
  name: string,
  description: string,
  inputSchema: JsonSchema,
): Promise<{ description: string; inputSchema: JsonSchema }> {
  if (name === "Monitor" && experimentManager.isEnabled("cloud_monitors")) {
    return {
      description: (MonitorCloudDescription as string).trim(),
      inputSchema: MonitorCloudSchema as JsonSchema,
    };
  }
  if (
    name === "Wake" &&
    getRuntimeSessionSource() === "interactive-cli" &&
    process.env.LETTA_DESKTOP_MODE !== "1"
  ) {
    return {
      description: `${description.trimEnd()}\n\nWakes fire only while this session is running.`,
      inputSchema,
    };
  }
  if (name !== "Handoff") {
    return { description, inputSchema };
  }
  let environmentRouting = false;
  try {
    environmentRouting = getBackend().capabilities.environmentRouting;
  } catch {
    environmentRouting = false;
  }
  const schema = buildHandoffSchema();
  if (environmentRouting) return { description, inputSchema: schema };
  return {
    description,
    inputSchema: stripRoutingFromHandoffSchema(schema),
  };
}

export function injectSubagentsIntoAgentDescription(
  baseDescription: string,
  subagents: Array<{
    name: string;
    description: string;
    recommendedModel: string;
  }>,
): string {
  if (subagents.length === 0) {
    return baseDescription;
  }

  const agentsSection = subagents
    .map((agent) => {
      return `### ${agent.name}
- **Purpose**: ${agent.description}
- **Recommended model**: ${agent.recommendedModel}`;
    })
    .join("\n\n");

  return `${baseDescription}\n\n## Available Agents\n\n${agentsSection}`;
}
