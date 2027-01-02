import type { LettaCodeModelEntry } from "@letta-ai/letta-agent-sdk";
import { useMemo, useState } from "react";
import {
  type SessionModelSelection,
  sessionModelEffort,
  sessionModelVariants,
} from "@/cli/app/session-model-selection";
import { ModelReasoningSelector } from "@/cli/components/ModelReasoningSelector";
import { ModelSelector } from "@/cli/components/ModelSelector";
import type { ModelSelectorSelection } from "@/cli/components/model-selector-helpers";

const EMPTY_ENTRIES: LettaCodeModelEntry[] = [];

export function SessionModelPicker({
  entries = EMPTY_ENTRIES,
  loading,
  handles,
  aliases,
  currentModel,
  currentModelEntry,
  local,
  onOpenConnect,
  refresh,
  onSelect,
  onCancel,
}: {
  entries?: LettaCodeModelEntry[];
  loading?: boolean;
  handles?: string[] | null;
  aliases?: Record<string, string>;
  currentModel?: string;
  currentModelEntry?: LettaCodeModelEntry;
  local: boolean;
  onOpenConnect: () => void;
  refresh: () => Promise<void>;
  onSelect: (selection: SessionModelSelection) => void;
  onCancel: () => void;
}) {
  const [model, setModel] = useState<ModelSelectorSelection>();
  const tiers = useMemo(
    () => (model ? sessionModelVariants(entries, model) : []),
    [entries, model],
  );
  const options = useMemo(
    () =>
      tiers.map((entry) => ({
        modelId: entry.id,
        effort: sessionModelEffort(entry.updateArgs),
      })),
    [tiers],
  );
  if (model && tiers.length > 1) {
    const initialEntry =
      tiers.find(
        (entry) =>
          model.handle === currentModel && entry.id === currentModelEntry?.id,
      ) ??
      tiers.find((entry) => entry.id === model.id) ??
      tiers.find((entry) => entry.isDefault) ??
      tiers[0];
    return (
      <ModelReasoningSelector
        modelLabel={model.label}
        initialModelId={initialEntry?.id ?? ""}
        options={options}
        onSelect={(option) => {
          const entry = tiers.find((tier) => tier.id === option.modelId);
          if (entry) onSelect({ entry, handle: model.handle });
        }}
        onCancel={() => setModel(undefined)}
      />
    );
  }
  return (
    <ModelSelector
      entries={entries}
      isLoading={loading}
      handles={handles}
      aliases={aliases}
      currentModelHandle={currentModel}
      currentModelContextWindow={currentModelEntry?.updateArgs?.context_window}
      currentModelServiceTier={
        typeof currentModelEntry?.updateArgs?.service_tier === "string"
          ? currentModelEntry.updateArgs.service_tier
          : undefined
      }
      localModelCatalog={local}
      onOpenConnect={onOpenConnect}
      refresh={refresh}
      onCancel={onCancel}
      onSelect={(model) => {
        const variants = sessionModelVariants(entries, model);
        if (variants.length > 1) setModel(model);
        else onSelect({ entry: variants[0], handle: model.handle });
      }}
    />
  );
}
