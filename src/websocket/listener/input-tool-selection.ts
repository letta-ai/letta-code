import { isClientPreferences } from "@/tools/client-preferences";
import { isToolsetPreference } from "@/tools/toolset-catalog";
import type { ClientToolsetConfig } from "@/types/protocol_v2";
import { isRuntimeStartExternalToolsGroup } from "./external-tool-protocol";
import { isObjectRecord, isStringArray } from "./protocol-validation";
import { isInputRuntimeSettings } from "./runtime-start-validation";

export function isClientToolsetConfig(
  value: unknown,
): value is ClientToolsetConfig {
  if (!isObjectRecord(value)) return false;
  return (
    (value.base === undefined || isToolsetPreference(value.base)) &&
    (value.include === undefined || isStringArray(value.include))
  );
}

export function getInputRuntimeStateError(
  payload: Record<string, unknown>,
): string | null {
  const tools = payload.external_tools;
  if (
    tools !== undefined &&
    (!isObjectRecord(tools) ||
      typeof tools.hash !== "string" ||
      !isRuntimeStartExternalToolsGroup(tools))
  )
    return "Protocol violation: invalid input.payload.external_tools";
  if (
    payload.runtime_settings !== undefined &&
    !isInputRuntimeSettings(payload.runtime_settings)
  )
    return "Protocol violation: invalid input.payload.runtime_settings";
  return null;
}

export function getInputToolSelectionError(
  payload: Record<string, unknown>,
): string | null {
  const stateError = getInputRuntimeStateError(payload);
  if (stateError) return stateError;
  if (
    payload.routing_context !== undefined &&
    !isObjectRecord(payload.routing_context)
  )
    return "Protocol violation: invalid input.payload.routing_context";
  if (
    payload.client_tool_allowlist !== undefined &&
    !isStringArray(payload.client_tool_allowlist)
  )
    return "Protocol violation: input.payload.client_tool_allowlist must be string[]";
  if (
    payload.client_toolset !== undefined &&
    !isClientToolsetConfig(payload.client_toolset)
  )
    return "Protocol violation: input.payload.client_toolset must contain an optional valid base and string[] include";
  if (
    payload.client_preferences !== undefined &&
    !isClientPreferences(payload.client_preferences)
  )
    return "Protocol violation: client_preferences must contain only an optional toolset with include: known bundled tool names[]";
  if (
    payload.exclude_interactive_tools !== undefined &&
    typeof payload.exclude_interactive_tools !== "boolean"
  )
    return "Protocol violation: input.payload.exclude_interactive_tools must be boolean";
  return null;
}
