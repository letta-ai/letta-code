import { getRuntimeContext } from "@/runtime-context";
import {
  RECALL_FORK_ENV,
  type RuntimeExecutionSettings,
} from "@/runtime-execution-settings";

export function getToolExecutionError(
  toolName: string,
  contextId: string | undefined,
  context:
    | { runtimeContext?: { executionSettings?: RuntimeExecutionSettings } }
    | undefined,
): string | undefined {
  if (contextId && !context)
    return `Tool execution context not found: ${contextId}`;
  const settings = (context?.runtimeContext ?? getRuntimeContext())
    ?.executionSettings;
  const recallFork = settings
    ? settings.recall_fork
    : process.env[RECALL_FORK_ENV] === "1";
  if (recallFork && toolName !== "Bash" && toolName !== "Read") {
    return "Recall can only execute Bash and Read.";
  }
  return undefined;
}
