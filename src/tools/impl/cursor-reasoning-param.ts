import type { ModelListItem, ModelParameterValue } from "@cursor/sdk";

export function cursorReasoningParameter(
  parameters: ModelListItem["parameters"],
) {
  const isReasoning = (name?: string) =>
    /^(?:effort|reasoning(?:[ _-]?effort)?)$/i.test(name ?? "");
  return (
    parameters?.find((entry) => isReasoning(entry.id)) ??
    parameters?.find((entry) => isReasoning(entry.displayName))
  );
}

const VALUE_ALIASES: Record<string, string> = {
  xhigh: "extra-high",
  "extra-high": "xhigh",
};

export function resolveCursorReasoningParamFromModels(
  modelId: string,
  reasoningEffort: string,
  models: readonly ModelListItem[],
): ModelParameterValue {
  const model =
    models.find((entry) => entry.id === modelId) ??
    models.find((entry) => entry.aliases?.includes(modelId));
  const param = cursorReasoningParameter(model?.parameters);
  if (!param) {
    return { id: "effort", value: reasoningEffort };
  }
  const allowed = new Set(param.values?.map((entry) => entry.value));
  const alias = VALUE_ALIASES[reasoningEffort];
  const value =
    !allowed.has(reasoningEffort) && alias && allowed.has(alias)
      ? alias
      : reasoningEffort;
  if (allowed.size && !allowed.has(value))
    throw new Error(
      `Unsupported Cursor reasoning effort for ${modelId}: ${reasoningEffort}`,
    );
  return { id: param.id, value };
}

export async function resolveCursorReasoningParams(
  modelId: string,
  reasoningEffort: string | undefined,
  listModels: () => Promise<readonly ModelListItem[]>,
): Promise<ModelParameterValue[] | undefined> {
  if (reasoningEffort === undefined) return undefined;
  const separator = reasoningEffort.indexOf("=");
  if (separator >= 0) {
    if (!separator || separator === reasoningEffort.length - 1)
      throw new Error(
        "Cursor model parameters require a non-empty key and value",
      );
    return [
      {
        id: reasoningEffort.slice(0, separator),
        value: reasoningEffort.slice(separator + 1),
      },
    ];
  }
  const models = await listModels().catch(() => []);
  return [
    resolveCursorReasoningParamFromModels(modelId, reasoningEffort, models),
  ];
}
