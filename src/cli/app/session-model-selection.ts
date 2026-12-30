import type {
  LettaCodeModelEntry,
  LettaCodeSession,
  ListModelsResult,
} from "@letta-ai/letta-agent-sdk";
import type { ModelReasoningSelection } from "@/agent/model";
import { formatReasoningEffortTag } from "@/agent/reasoning-effort-label";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import {
  baseHandleForByokAlias,
  type ModelSelectorSelection,
} from "@/cli/components/model-selector-helpers";
import {
  isOpenAICompatibleProxyModel,
  OPENAI_COMPATIBLE_PROXY_UPDATE_ARG,
} from "@/utils/openai-endpoint";
import { isRecord } from "@/utils/type-guards";

export type SessionModelSelection = {
  entry?: LettaCodeModelEntry;
  handle: string;
};

export function sessionModelVariants(
  entries: readonly LettaCodeModelEntry[],
  model: ModelSelectorSelection,
) {
  const proxyVariants = entries.filter(
    (entry) =>
      entry.handle === model.handle &&
      isOpenAICompatibleProxyModel(
        entry.updateArgs?.provider_type,
        entry.updateArgs?.[OPENAI_COMPATIBLE_PROXY_UPDATE_ARG],
      ),
  );
  const handle = proxyVariants.length
    ? model.handle
    : (model.registryHandle ?? model.handle);
  const variants = (proxyVariants.length ? proxyVariants : entries).filter(
    (entry) =>
      entry.handle === handle &&
      entry.updateArgs?.context_window === model.updateArgs?.context_window &&
      (entry.updateArgs?.service_tier ?? null) ===
        (model.updateArgs?.service_tier ?? null),
  );
  return variants.length > 0
    ? variants
    : proxyVariants.length
      ? proxyVariants
      : entries.filter(
          (entry) => entry.id === model.id && entry.handle === model.handle,
        );
}

export function sessionModelEffort(
  settings?: Record<string, unknown> | null,
): ModelReasoningSelection {
  if (
    settings?.enable_reasoner === false ||
    (isRecord(settings?.thinking) && settings.thinking.type === "disabled")
  )
    return "none";
  const value =
    (isRecord(settings?.reasoning)
      ? settings.reasoning.reasoning_effort
      : undefined) ??
    settings?.reasoning_effort ??
    settings?.effort ??
    (isRecord(settings?.thinking_config) &&
    typeof settings.thinking_config.thinking_level === "string"
      ? settings.thinking_config.thinking_level.toLowerCase()
      : undefined);
  if (typeof value !== "string") return null;
  switch (value) {
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
    case "none":
      return value;
    default:
      return null;
  }
}

export async function applySessionModelSelection(
  session: Pick<LettaCodeSession, "updateModel">,
  selection: SessionModelSelection | string | undefined,
  state: Snapshot,
  loadCatalog: () => Promise<ListModelsResult>,
) {
  const target =
    typeof selection === "string"
      ? await resolveSessionModelArgument(await loadCatalog(), selection)
      : (selection ?? nextSessionModelEffort(await loadCatalog(), state));
  if (!target) return;
  const { entry, handle } = target;
  const result = await session.updateModel({
    modelId: entry?.id,
    modelHandle: handle || undefined,
  });
  const requestedEffort = sessionModelEffort(entry?.updateArgs);
  const effort = sessionModelEffort(result.modelSettings);
  const model = result.modelHandle ?? handle;
  const label = modelLabelWithoutEffort(entry?.label) ?? model;
  const hasDistinctMaxTier = sessionHasDistinctMaxTier(
    await loadCatalog().catch(() => undefined),
    entry ?? model,
  );
  const tag = (value: string) =>
    formatReasoningEffortTag(value, hasDistinctMaxTier);
  const confirmed =
    requestedEffort && effort
      ? tag(requestedEffort) === tag(effort)
      : requestedEffort === effort;
  const effortMessage = effort ? ` (reasoning effort: ${tag(effort)})` : "";
  const warning =
    requestedEffort && !confirmed
      ? ` The server did not confirm ${tag(requestedEffort)} reasoning effort.`
      : "";
  return {
    model,
    modelEntry: confirmed ? entry : undefined,
    modelEffort: effort,
    modelHasDistinctMaxTier: hasDistinctMaxTier,
    modelConfiguration: readModelConfiguration({
      model_settings: result.modelSettings,
    }),
    picker: undefined,
    error: undefined,
    commandOutput: `Model updated to ${label}${effortMessage}.${warning}`,
  };
}

async function resolveSessionModelArgument(
  { entries }: ListModelsResult,
  argument: string,
) {
  const entry =
    entries.find((entry) => entry.id === argument) ??
    entries.find((entry) => entry.handle === argument && entry.isDefault);
  if (entry) return { entry, handle: entry.handle };
  if (!argument.includes("/")) throw new Error(`Model not found: ${argument}`);
  return { handle: argument, entry: undefined };
}

export function projectModelPicker(
  catalog: ListModelsResult | undefined,
  state: Snapshot,
  loading = !catalog,
): Partial<Snapshot> {
  return {
    modelEntry:
      state.modelEntry ??
      (catalog &&
        state.modelConfiguration &&
        findCurrentModelEntry(catalog, state)),
    picker: {
      kind: "model",
      loading,
      models: catalog?.entries,
      handles: catalog?.availableHandles,
      aliases: catalog?.byokProviderAliases,
    },
  };
}

type ModelSource = {
  model?: string | null;
  model_settings?: unknown;
  context_window_limit?: number | null;
};

type ModelManagement = {
  agents: {
    retrieve(id: string): Promise<ModelSource & { name?: string }>;
  };
  conversations: { retrieve(id: string): Promise<ModelSource> };
};

export async function loadSessionModelContext(
  ready: Awaited<ReturnType<LettaCodeSession["ready"]>>,
  management: ModelManagement | undefined,
) {
  if (!management) return;
  const [agent, conversation] = await Promise.all([
    ready.agentId
      ? management.agents.retrieve(ready.agentId).catch(() => undefined)
      : undefined,
    ready.conversationId && ready.conversationId !== "default"
      ? management.conversations
          .retrieve(ready.conversationId)
          .catch(() => undefined)
      : undefined,
  ]);
  const modelConfiguration = readModelConfiguration(
    conversation?.model_settings ||
      (conversation?.model && conversation.model !== agent?.model)
      ? conversation
      : agent,
  );
  return {
    agentName: agent?.name,
    modelConfiguration: {
      ...modelConfiguration,
      contextWindow:
        (isRecord(conversation)
          ? conversation.context_window_limit
          : undefined) ?? modelConfiguration.contextWindow,
    },
    modelEffort: modelConfiguration.effort,
  };
}

export type SessionModelConfiguration = {
  contextWindow?: unknown;
  serviceTier?: unknown;
  effort: ModelReasoningSelection;
};

function readModelConfiguration(entity: unknown): SessionModelConfiguration {
  const record = isRecord(entity) ? entity : undefined;
  const settings = isRecord(record?.model_settings)
    ? record.model_settings
    : undefined;
  const legacy = isRecord(record?.llm_config) ? record.llm_config : undefined;
  return {
    contextWindow: record?.context_window_limit ?? legacy?.context_window,
    serviceTier: settings?.service_tier ?? legacy?.service_tier,
    effort: sessionModelEffort(settings) ?? sessionModelEffort(legacy),
  };
}

function findCurrentModelEntry(catalog: ListModelsResult, state: Snapshot) {
  const handle = state.model;
  if (!handle) return;
  const { contextWindow, serviceTier, effort } = state.modelConfiguration ?? {};
  const registryHandle = baseHandleForByokAlias(
    handle,
    catalog.byokProviderAliases ?? {},
  );
  const candidates = catalog.entries.filter(
    (entry) => entry.handle === handle || entry.handle === registryHandle,
  );
  const exactProxy = candidates.filter(
    (entry) =>
      entry.handle === handle &&
      isOpenAICompatibleProxyModel(
        entry.updateArgs?.provider_type,
        entry.updateArgs?.[OPENAI_COMPATIBLE_PROXY_UPDATE_ARG],
      ),
  );
  const modelCandidates = exactProxy.length ? exactProxy : candidates;
  const hasDistinctMaxTier = modelCandidates.some(
    (entry) => sessionModelEffort(entry.updateArgs) === "max",
  );
  const matchingEffort = modelCandidates.filter((entry) => {
    const candidate = sessionModelEffort(entry.updateArgs);
    return (
      effort &&
      candidate &&
      formatReasoningEffortTag(candidate, hasDistinctMaxTier) ===
        formatReasoningEffortTag(effort, hasDistinctMaxTier)
    );
  });
  const preferred = matchingEffort.length ? matchingEffort : modelCandidates;
  const exactTier = preferred.filter(
    (entry) =>
      (entry.updateArgs?.service_tier ?? null) === (serviceTier ?? null),
  );
  const variants = exactTier.length ? exactTier : preferred;
  const exactWindow = variants.filter(
    (entry) => entry.updateArgs?.context_window === contextWindow,
  );
  const choices = exactWindow.length ? exactWindow : variants;
  return choices.find((entry) => entry.isDefault) ?? choices[0];
}

function nextSessionModelEffort(
  catalog: ListModelsResult,
  state: Snapshot,
): SessionModelSelection | undefined {
  if (!state.model) return;
  const current = state.modelEntry ?? findCurrentModelEntry(catalog, state);
  if (!current) return;
  const order: ModelReasoningSelection[] = [
    null,
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  const options = sessionModelVariants(catalog.entries, current).sort(
    (a, b) =>
      order.indexOf(sessionModelEffort(a.updateArgs)) -
      order.indexOf(sessionModelEffort(b.updateArgs)),
  );
  if (options.length < 2) return;
  const index = options.findIndex((option) => option.id === current.id);
  return { entry: options[(index + 1) % options.length], handle: state.model };
}

export function sessionHasDistinctMaxTier(
  catalog: ListModelsResult | undefined,
  model: LettaCodeModelEntry | string,
): boolean | undefined {
  if (!catalog) return undefined;
  const { entries } = catalog;
  const variants =
    typeof model === "string"
      ? entries.filter((entry) => entry.handle === model)
      : sessionModelVariants(entries, model);
  if (variants.length === 0) return undefined;
  return variants.some(
    (entry) => sessionModelEffort(entry.updateArgs) === "max",
  );
}

export function sessionDisplayEffort(
  state: Pick<Snapshot, "modelEffort" | "modelHasDistinctMaxTier">,
) {
  return (
    state.modelEffort &&
    formatReasoningEffortTag(state.modelEffort, state.modelHasDistinctMaxTier)
  );
}

export function modelLabelWithoutEffort(label?: string) {
  return label?.replace(/ \((?:low|medium|high|xhigh|max|minimal)\)$/i, "");
}

export function pendingModelSelection(
  selection?: SessionModelSelection | string,
): Partial<Snapshot> {
  const name =
    typeof selection === "string"
      ? selection
      : (selection?.entry?.label ?? selection?.handle);
  return {
    picker: undefined,
    error: undefined,
    commandOutput: name
      ? `Switching model to ${name}…`
      : "Switching reasoning effort…",
  };
}
