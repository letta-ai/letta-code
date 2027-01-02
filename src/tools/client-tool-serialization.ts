import { getRuntimeSessionSource } from "@/runtime-context";
import { codeModeSignatures } from "@/tools/code-mode-signatures";
import { debugLog } from "@/utils/debug";
import {
  type ModelFacingToolForm,
  serializeFunctionOnlyToolPayload,
} from "./model-facing-tool";

const CODE_MODE_TOP_LEVEL = new Set([
  "CodeMode",
  "CodeModeWait",
  "TaskStop",
  "Agent",
  "Handoff",
  "Workflow",
  "SendAgentMessage",
  "ListAgents",
  "Monitor",
  "WatchPR",
  "WatchThread",
  "Wake",
  "AskUserQuestion",
  "TrustWorkspace",
]);

const LISTENER_DIRECT_TOOLS = new Set([
  "Memory",
  "Skill",
  "EnterWorktree",
  "ExitWorktree",
  "SetWorkingDirectory",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
]);

export function isListenerCodeModeEnabled(): boolean {
  return (
    process.env.LETTA_LISTENER_CODE_MODE === "1" &&
    getRuntimeSessionSource() === "listen"
  );
}

export const SCRIPT_EXCLUDED_TOOLS = new Set([
  "CodeModeWait",
  "AskUserQuestion",
  "TrustWorkspace",
  "Workflow",
  "CodeMode",
  "Monitor",
]);

interface ClientToolShape {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface BuiltInToolShape {
  modelForm: ModelFacingToolForm;
}

interface NamedToolShape extends ClientToolShape {}

interface ExternallyOwnedNamedToolShape extends NamedToolShape {
  connectionId?: string;
}

export function selectModelFacingExternalTools<
  T extends ExternallyOwnedNamedToolShape,
>(
  externalTools: ReadonlyMap<string, T>,
  preferredConnectionId?: string | null,
): Map<string, T> {
  const modelFacingTools = new Map<string, T>();
  for (const tool of externalTools.values()) {
    const existing = modelFacingTools.get(tool.name);
    if (
      preferredConnectionId != null &&
      existing?.connectionId === preferredConnectionId &&
      tool.connectionId !== preferredConnectionId
    ) {
      continue;
    }
    modelFacingTools.set(tool.name, tool);
  }
  return modelFacingTools;
}

export function serializeClientTools(
  registry: ReadonlyMap<string, BuiltInToolShape>,
  externalTools: ReadonlyMap<string, NamedToolShape>,
  modTools: ReadonlyMap<string, NamedToolShape>,
  getServerToolName: (name: string) => string,
  codeModeOnly = false,
): ClientToolShape[] {
  const builtInTools = Array.from(registry.entries())
    .filter(([name]) => !externalTools.has(name) && !modTools.has(name))
    .map(([name, tool]) =>
      serializeFunctionOnlyToolPayload(getServerToolName(name), tool.modelForm),
    );
  for (const name of externalTools.keys()) {
    if (modTools.has(name)) {
      debugLog(
        "tools",
        "mod tool %s shadows external tool with same name",
        name,
      );
    }
  }
  const externalClientTools = Array.from(externalTools.values()).filter(
    (tool) => !modTools.has(tool.name),
  );
  const clientTools = [
    ...builtInTools,
    ...externalClientTools,
    ...modTools.values(),
  ];
  const listenerCodeMode = codeModeOnly && isListenerCodeModeEnabled();
  const isDirect = (name: string) =>
    CODE_MODE_TOP_LEVEL.has(name) ||
    externalTools.has(name) ||
    (listenerCodeMode && LISTENER_DIRECT_TOOLS.has(name));
  const signatures =
    registry.has("CodeMode") &&
    !externalTools.has("CodeMode") &&
    !modTools.has("CodeMode")
      ? codeModeSignatures(
          clientTools.filter(
            ({ name }) =>
              !SCRIPT_EXCLUDED_TOOLS.has(name) &&
              (!codeModeOnly || !isDirect(name)),
          ),
          codeModeOnly,
        )
      : "";
  return clientTools
    .filter(({ name }) => !codeModeOnly || !signatures || isDirect(name))
    .map(({ name, description, parameters }) => ({
      name,
      description:
        signatures && name === "CodeMode"
          ? `${description}\n\n${signatures}`
          : description,
      parameters,
    }));
}
