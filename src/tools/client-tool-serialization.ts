import { codeModeSignatures } from "@/tools/code-mode-signatures";
import { debugLog } from "@/utils/debug";
import {
  type ModelFacingToolForm,
  serializeFunctionOnlyToolPayload,
} from "./model-facing-tool";

const CODE_MODE_TOP_LEVEL = new Set([
  "CodeMode",
  "TaskStop",
  "AskUserQuestion",
]);

export const SCRIPT_EXCLUDED_TOOLS = new Set([
  "AskUserQuestion",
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
  return clientTools
    .filter(({ name }) => !codeModeOnly || CODE_MODE_TOP_LEVEL.has(name))
    .map(({ name, description, parameters }) => ({
      name,
      description:
        codeModeOnly && name === "CodeMode"
          ? `${description}\n\n${codeModeSignatures(clientTools.filter((tool) => !CODE_MODE_TOP_LEVEL.has(tool.name) && !SCRIPT_EXCLUDED_TOOLS.has(tool.name)))}`
          : description,
      parameters,
    }));
}
