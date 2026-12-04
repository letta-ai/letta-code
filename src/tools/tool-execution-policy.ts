import { canonicalToolName } from "@/permissions/canonical";
import { getRuntimeContext } from "@/runtime-context";
import {
  type RuntimeExecutionSettings,
  readRuntimeAllowedTools,
} from "@/runtime-execution-settings";
import { getServerToolName } from "./tool-name-mapping";

export function getToolExecutionError(
  toolName: string,
  contextId: string | undefined,
  context:
    | {
        runtimeContext?: { executionSettings?: RuntimeExecutionSettings };
        toolRegistry: ReadonlyMap<string, unknown>;
        externalTools: ReadonlyMap<string, unknown>;
        modTools: ReadonlyMap<string, unknown>;
      }
    | undefined,
): string | undefined {
  if (contextId && !context)
    return `Tool execution context not found: ${contextId}`;
  const settings = (context?.runtimeContext ?? getRuntimeContext())
    ?.executionSettings;
  const allowedTools = settings
    ? settings.runtime_allowed_tools
    : readRuntimeAllowedTools(process.env);
  if (allowedTools === undefined) return undefined;

  const allowedFamilies = new Set(allowedTools.map(canonicalToolName));
  const isAllowed = (name: string) =>
    allowedFamilies.has(canonicalToolName(name));
  if (isAllowed(toolName)) return undefined;

  const available = context
    ? [
        ...new Set(
          [
            ...[...context.toolRegistry.keys()].map(getServerToolName),
            ...context.externalTools.keys(),
            ...context.modTools.keys(),
          ].filter(isAllowed),
        ),
      ]
    : allowedTools;
  return `Tool "${toolName}" is not allowed in this forked subagent. Allowed tools: ${available.join(", ") || "none"}.`;
}
