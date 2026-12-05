import type { ModEvents } from "@/mods/event-emitter";
import type { ModPermissionDefinition } from "@/mods/permission-registry";
import type { ModToolDefinition } from "@/mods/tool-registry";
import type { ModContext } from "@/mods/types";
import type { RuntimeContextSnapshot } from "@/runtime-context";
import type {
  ExternalToolDefinition,
  ExternalToolExecutor,
} from "./external-tool-types";
import type { JsonSchema, ModelFacingToolForm } from "./model-facing-tool";
import type { PermissionModeState } from "./permission-mode-state";

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

interface ToolDefinition {
  schema: ToolSchema;
  modelForm: ModelFacingToolForm;
  fn: (args: Record<string, unknown>) => Promise<unknown>;
}

export type ToolRegistry = Map<string, ToolDefinition>;

export type ToolExecutionContextSnapshot = {
  shouldEnqueueBackground?: () => Promise<boolean>;
  toolRegistry: ToolRegistry;
  externalTools: Map<string, ExternalToolDefinition>;
  externalExecutor?: ExternalToolExecutor;
  modContext?: ModContext;
  modEvents?: ModEvents;
  modPermissions: Map<string, ModPermissionDefinition>;
  modTools: Map<string, ModToolDefinition>;
  workingDirectory: string;
  runtimeContext: RuntimeContextSnapshot;
  permissionModeState: PermissionModeState;
};

const EXECUTION_CONTEXTS_KEY = Symbol.for("@letta/toolExecutionContexts");

export function getExecutionContexts(): Map<
  string,
  ToolExecutionContextSnapshot
> {
  const global = globalThis as typeof globalThis & {
    [EXECUTION_CONTEXTS_KEY]?: Map<string, ToolExecutionContextSnapshot>;
  };
  global[EXECUTION_CONTEXTS_KEY] ??= new Map();
  return global[EXECUTION_CONTEXTS_KEY];
}

const holders = new Map<string, number>();
const deferredReleases = new Set<string>();

export function retainToolContext(
  contextId?: string | null,
): (() => void) | undefined {
  if (!contextId) return undefined;
  holders.set(contextId, (holders.get(contextId) ?? 0) + 1);
  return () => {
    const count = (holders.get(contextId) ?? 1) - 1;
    if (count > 0) {
      holders.set(contextId, count);
    } else {
      holders.delete(contextId);
      if (deferredReleases.delete(contextId))
        getExecutionContexts().delete(contextId);
    }
  };
}

export function isToolContextRetained(contextId: string): boolean {
  return holders.has(contextId);
}

export function releaseToolExecutionContext(contextId: string): void {
  if (holders.has(contextId)) deferredReleases.add(contextId);
  else getExecutionContexts().delete(contextId);
}
