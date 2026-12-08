import chalk from "chalk";
import { DEFAULT_PRODUCT_STATUS_ORDER } from "@/cli/display/product-status/order";
import type { ModContext, ModPanel, ModPanelRenderContext } from "@/mods/types";
import { columns, link, row } from "./formatting";

export type ModPanelPlacement = "above" | "below";

export function newestPanel(panels: ModPanel[]): ModPanel | null {
  return [...panels].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

export function getPlacedModPanels(
  panels: Record<string, ModPanel>,
  placement: ModPanelPlacement,
): ModPanel[] {
  const panelList = Object.values(panels);
  if (placement === "below") {
    return panelList
      .filter((panel) => panel.order < 0)
      .sort((a, b) => b.order - a.order || b.updatedAt - a.updatedAt);
  }

  const additivePanels = panelList
    .filter((panel) => panel.order > DEFAULT_PRODUCT_STATUS_ORDER)
    .sort((a, b) => b.order - a.order || b.updatedAt - a.updatedAt);
  const productStatusPanel = newestPanel(
    panelList.filter((panel) => panel.order === DEFAULT_PRODUCT_STATUS_ORDER),
  );

  return productStatusPanel
    ? [...additivePanels, productStatusPanel]
    : additivePanels;
}

export function renderModPanelLines(
  panel: ModPanel,
  width: number,
  context: ModContext,
): string[] {
  let result: string | string[];
  try {
    const renderContext: ModPanelRenderContext = {
      ...context,
      width,
      row,
      columns,
      link,
      chalk,
    };
    result = panel.render(renderContext);
  } catch {
    return [];
  }
  const lines = Array.isArray(result)
    ? result.map(String)
    : String(result).split("\n");
  if (lines.every((line) => line.trim().length === 0)) return [];
  return lines;
}
