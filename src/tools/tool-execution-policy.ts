import { canonicalToolName } from "@/permissions/canonical";
import { getRuntimeContext } from "@/runtime-context";
import {
  RECALL_FORK_ENV,
  type RuntimeExecutionSettings,
} from "@/runtime-execution-settings";
import { getServerToolName } from "./tool-name-mapping";

function isRecallTool(name: string): boolean {
  const family = canonicalToolName(name);
  return family === "Bash" || family === "Read";
}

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
  const recallFork = settings
    ? settings.recall_fork
    : process.env[RECALL_FORK_ENV] === "1";
  if (recallFork && !isRecallTool(toolName)) {
    const available = context
      ? [
          ...new Set(
            [
              ...[...context.toolRegistry.keys()].map(getServerToolName),
              ...context.externalTools.keys(),
              ...context.modTools.keys(),
            ].filter(isRecallTool),
          ),
        ]
      : [];
    return available.length > 0
      ? `Recall can only execute these tools: ${available.join(", ")}.`
      : "Recall can only execute shell and file-read tools.";
  }
  return undefined;
}
