import { fuzzyFilter, matchesKey } from "@earendil-works/pi-tui";
import type { LettaCodeModelEntry } from "@letta-ai/letta-agent-sdk";
import { formatXhighEffortLabel } from "@/agent/reasoning-effort-label";
import {
  modelLabelWithoutEffort,
  type SessionModelSelection,
  sessionModelEffort,
} from "@/cli/app/session-model-selection";
import type { Snapshot } from "@/cli/app/terminal-snapshot";
import { ListDialog, pointer } from "@/tui/list-dialog";
import { sanitizeLine } from "@/tui/sanitize";
import { theme } from "@/tui/theme";

export type ModelRow = {
  key: string;
  handle: string;
  label: string;
  description: string;
  provider: string;
  variants: LettaCodeModelEntry[];
  current: boolean;
};

type TierRow = { kind: "tier"; entry: LettaCodeModelEntry; label: string };
type PickerRow = ModelRow | TierRow;

function groupKey(entry: LettaCodeModelEntry): string {
  return JSON.stringify([
    entry.handle,
    entry.updateArgs?.context_window ?? null,
    entry.updateArgs?.service_tier ?? null,
  ]);
}

export function buildModelRows(
  picker: NonNullable<Snapshot["picker"]>,
  state: Pick<Snapshot, "model" | "modelEntry">,
): ModelRow[] {
  const entries = picker.models ?? [];
  const available = picker.handles?.length ? new Set(picker.handles) : null;
  const groups = new Map<string, ModelRow>();
  for (const entry of entries) {
    if (available && !available.has(entry.handle)) continue;
    const key = groupKey(entry);
    const existing = groups.get(key);
    if (existing) {
      existing.variants.push(entry);
      if (entry.isDefault)
        existing.description = sanitizeLine(entry.description);
      continue;
    }
    groups.set(key, {
      key,
      handle: entry.handle,
      label: sanitizeLine(modelLabelWithoutEffort(entry.label) ?? entry.handle),
      description: describe(entry),
      provider: sanitizeLine(entry.handle.split("/")[0] ?? ""),
      variants: [entry],
      current: false,
    });
  }
  const known = new Set(entries.map((entry) => entry.handle));
  for (const handle of picker.handles ?? []) {
    if (known.has(handle)) continue;
    groups.set(`handle:${handle}`, {
      key: `handle:${handle}`,
      handle,
      label: sanitizeLine(handle.split("/").slice(1).join("/") || handle),
      description: "",
      provider: sanitizeLine(handle.split("/")[0] ?? ""),
      variants: [],
      current: false,
    });
  }
  const rows = [...groups.values()];
  const currentId = state.modelEntry?.id;
  const byEntry = rows.find((row) =>
    row.variants.some((entry) => entry.id === currentId),
  );
  const current = byEntry ?? rows.find((row) => row.handle === state.model);
  if (current) current.current = true;
  const rank = (row: ModelRow) =>
    row.current ? 0 : row.variants.some((entry) => entry.isFeatured) ? 1 : 2;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

const TIER_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

function tierRank(entry: LettaCodeModelEntry): number {
  const effort = sessionModelEffort(entry.updateArgs);
  return effort === null ? -1 : TIER_ORDER.indexOf(effort);
}

function describe(entry: LettaCodeModelEntry): string {
  return sanitizeLine(entry.description).replace(
    /\s*\((?:no|minimal|low|medium|high|xhigh|extra high|max)[^)]*reasoning\)/i,
    "",
  );
}

export function tierLabel(
  entry: LettaCodeModelEntry,
  hasMaxTier: boolean,
): string {
  const effort = sessionModelEffort(entry.updateArgs);
  switch (effort) {
    case null:
      return "Default";
    case "none":
      return "Off";
    case "xhigh":
      return formatXhighEffortLabel(hasMaxTier);
    default:
      return effort.charAt(0).toUpperCase() + effort.slice(1);
  }
}

export class ModelSelector extends ListDialog<PickerRow> {
  private rows: ModelRow[] = [];
  private tiers?: { model: ModelRow; rows: TierRow[] };
  private loading = false;
  private refreshing = false;
  private error?: string;
  private state: Pick<Snapshot, "model" | "modelEntry"> = {};

  constructor(
    private readonly actions: {
      select(selection: SessionModelSelection): void;
      cancel(): void;
      refresh(): Promise<void>;
    },
  ) {
    super();
  }

  update(state: Snapshot): void {
    if (!state.picker) return;
    this.state = state;
    this.loading = state.picker.loading === true;
    this.error = state.error;
    this.rows = buildModelRows(state.picker, state);
    if (!this.tiers) this.filter(true);
  }

  private filter(keepCurrent: boolean): void {
    const query = this.search.getValue();
    const rows = query
      ? fuzzyFilter(
          this.rows,
          query,
          (row) => `${row.label} ${row.handle} ${row.provider}`,
        )
      : this.rows;
    const selected = this.current();
    this.setVisible(
      rows,
      keepCurrent
        ? (row) =>
            selected && "key" in selected && "key" in row
              ? row.key === selected.key
              : "current" in row && row.current
        : undefined,
    );
  }

  protected override onQueryChange(): void {
    this.filter(false);
  }

  protected override handleKey(data: string): boolean {
    if (matchesKey(data, "ctrl+r") && !this.tiers) {
      if (this.refreshing) return true;
      this.refreshing = true;
      void this.actions
        .refresh()
        .catch(() => {})
        .finally(() => {
          this.refreshing = false;
        });
      return true;
    }
    if (this.tiers && matchesKey(data, "escape")) {
      this.tiers = undefined;
      this.searchable = true;
      this.search.focused = this.focused;
      this.filter(true);
      return true;
    }
    return false;
  }

  protected choose(row: PickerRow): void {
    if ("kind" in row) {
      const handle = this.tiers?.model.handle ?? row.entry.handle;
      this.actions.select({ entry: row.entry, handle });
      return;
    }
    if (row.variants.length <= 1) {
      this.actions.select({ entry: row.variants[0], handle: row.handle });
      return;
    }
    const hasMax = row.variants.some(
      (entry) => sessionModelEffort(entry.updateArgs) === "max",
    );
    const rows = row.variants
      .map(
        (entry): TierRow => ({
          kind: "tier",
          entry,
          label: tierLabel(entry, hasMax),
        }),
      )
      .sort((a, b) => tierRank(a.entry) - tierRank(b.entry));
    this.tiers = { model: row, rows };
    this.searchable = false;
    this.search.focused = false;
    const preferred =
      rows.find((tier) => tier.entry.id === this.state.modelEntry?.id) ??
      rows.find((tier) => tier.entry.isDefault) ??
      rows.find((tier) => sessionModelEffort(tier.entry.updateArgs) === "high");
    this.setVisible(rows, (tier) => tier === preferred);
  }

  protected cancel(): void {
    this.actions.cancel();
  }

  protected title(): string {
    return this.tiers
      ? `Reasoning effort · ${this.tiers.model.label}`
      : "Select model";
  }

  protected rowHeight(): number {
    return 1;
  }

  protected rowLines(row: PickerRow, active: boolean): string[] {
    if ("kind" in row) {
      const current = row.entry.id === this.state.modelEntry?.id;
      return [
        pointer(active) +
          (current ? theme.success("✓ ") : "  ") +
          (active ? theme.accentBold(row.label) : row.label) +
          theme.dim(" reasoning effort"),
      ];
    }
    return [
      pointer(active) +
        (row.current ? theme.success("✓ ") : "  ") +
        (active ? theme.accentBold(row.label) : row.label) +
        theme.faint(` [${row.provider}]`) +
        (row.variants.length > 1 ? theme.faint(" ›") : "") +
        (row.description ? theme.dim(` · ${row.description}`) : ""),
    ];
  }

  protected emptyText(): string {
    if (this.error) return sanitizeLine(this.error);
    if (this.loading) return "Loading available models…";
    if (this.search.getValue()) return "No matching models";
    return "No models available. Run /connect on the app-server host to add provider keys.";
  }

  protected hint(): string {
    if (this.tiers) return "Enter select · ↑↓ navigate · Esc back";
    return `${this.visible.length} models · Enter select · ↑↓ navigate · Ctrl+R ${this.refreshing ? "refreshing…" : "refresh"} · Esc cancel`;
  }
}
