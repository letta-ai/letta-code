import type {
  LettaAgent,
  LettaAgentClient,
  LettaCodeModelEntry,
  LettaCodeSession,
} from "@letta-ai/letta-agent-sdk";
import type { ModelReasoningSelection } from "@/agent/model";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import {
  baseHandleForByokAlias,
  type ModelSelectorSelection,
} from "@/cli/components/model-selector-helpers";
import { isRecord } from "@/utils/type-guards";

export type SessionModelSelection = {
  entry?: LettaCodeModelEntry;
  handle: string;
};

export function sessionModelVariants(
  entries: readonly LettaCodeModelEntry[],
  model: ModelSelectorSelection,
) {
  const variants = entries.filter(
    (entry) =>
      entry.handle === (model.registryHandle ?? model.handle) &&
      entry.updateArgs?.context_window === model.updateArgs?.context_window &&
      (entry.updateArgs?.service_tier ?? null) ===
        (model.updateArgs?.service_tier ?? null),
  );
  return variants.length > 0
    ? variants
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
  session: LettaCodeSession,
  selection: SessionModelSelection | string | undefined,
  state: Snapshot,
  management?: Pick<LettaAgentClient, "agents" | "conversations">,
) {
  const target =
    typeof selection === "string"
      ? await resolveSessionModelArgument(session, selection)
      : (selection ??
        (await nextSessionModelEffort(session, state, management)));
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
  const effortMessage = effort ? ` (reasoning effort: ${effort})` : "";
  const warning =
    requestedEffort && requestedEffort !== effort
      ? ` The server did not confirm ${requestedEffort} reasoning effort.`
      : "";
  return {
    model,
    modelEntry: requestedEffort === effort ? entry : undefined,
    modelEffort: effort,
    picker: undefined,
    error: undefined,
    commandOutput: `Model updated to ${label}${effortMessage}.${warning}`,
  };
}

async function resolveSessionModelArgument(
  session: LettaCodeSession,
  argument: string,
) {
  const { entries } = await session.listModels();
  const entry =
    entries.find((entry) => entry.id === argument) ??
    entries.find((entry) => entry.handle === argument && entry.isDefault);
  if (entry) return { entry, handle: entry.handle };
  if (!argument.includes("/")) throw new Error(`Model not found: ${argument}`);
  return { handle: argument, entry: undefined };
}

export async function loadSessionModelPicker(
  session: LettaCodeSession,
  state: Snapshot,
  management?: Pick<LettaAgentClient, "agents" | "conversations">,
): Promise<Partial<Snapshot>> {
  const catalog = await session.listModels();
  const modelEntry =
    state.modelEntry ??
    (await readCurrentModelEntry(session, catalog, state.model, management));
  return {
    modelEntry,
    modelEffort:
      state.modelEffort ?? sessionModelEffort(modelEntry?.updateArgs),
    picker: {
      kind: "model",
      items: [],
      models: catalog.entries,
      handles: catalog.availableHandles,
      aliases: catalog.byokProviderAliases,
    },
  };
}

async function readCurrentModelEntry(
  session: LettaCodeSession,
  catalog: Awaited<ReturnType<LettaCodeSession["listModels"]>>,
  handle?: string,
  management?: Pick<LettaAgentClient, "agents" | "conversations">,
) {
  if (!management || !handle) return;
  const conversationId = session.conversationId;
  const agentId = session.agentId;
  const conversation =
    conversationId && conversationId !== "default"
      ? await management.conversations
          .retrieve(conversationId)
          .catch(() => undefined)
      : undefined;
  const entity =
    conversation?.model_settings || !agentId
      ? conversation
      : await management.agents.retrieve(agentId).catch(() => undefined);
  if (!isRecord(entity)) return;
  const settings = isRecord(entity.model_settings)
    ? entity.model_settings
    : undefined;
  const legacy = isRecord(entity.llm_config) ? entity.llm_config : undefined;
  const contextWindow = entity.context_window_limit ?? legacy?.context_window;
  const serviceTier = settings?.service_tier ?? legacy?.service_tier ?? null;
  const effort = sessionModelEffort(settings) ?? sessionModelEffort(legacy);
  const registryHandle = baseHandleForByokAlias(
    handle,
    catalog.byokProviderAliases ?? {},
  );
  const candidates = catalog.entries.filter(
    (entry) =>
      (entry.handle === handle || entry.handle === registryHandle) &&
      (entry.updateArgs?.service_tier ?? null) === serviceTier,
  );
  const exactWindow = candidates.filter(
    (entry) => entry.updateArgs?.context_window === contextWindow,
  );
  const variants = exactWindow.length ? exactWindow : candidates;
  return (
    (effort &&
      variants.find(
        (entry) => sessionModelEffort(entry.updateArgs) === effort,
      )) ||
    variants.find((entry) => entry.isDefault) ||
    variants[0]
  );
}

async function nextSessionModelEffort(
  session: LettaCodeSession,
  state: Snapshot,
  management?: Pick<LettaAgentClient, "agents" | "conversations">,
): Promise<SessionModelSelection | undefined> {
  if (!state.model) return;
  const catalog = await session.listModels();
  const current =
    state.modelEntry ??
    (await readCurrentModelEntry(session, catalog, state.model, management));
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

export function modelLabelWithoutEffort(label?: string) {
  return label?.replace(/ \((?:low|medium|high|xhigh|max|minimal)\)$/i, "");
}

export function projectSessionAgent(
  agent: LettaAgent,
  defaultConversation: boolean,
  state: Snapshot,
) {
  return {
    agentName: agent.name,
    ...(defaultConversation && state.modelEffort === undefined
      ? {
          modelEffort:
            sessionModelEffort(
              isRecord(agent.model_settings) ? agent.model_settings : undefined,
            ) ??
            sessionModelEffort(
              isRecord(agent.llm_config) ? agent.llm_config : undefined,
            ),
        }
      : {}),
  };
}
