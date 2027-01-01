import { Box } from "ink";
import { truncateToWidth } from "@/cli/display/statusline/formatting";
import {
  getPlacedModPanels,
  type ModPanelPlacement,
  renderModPanelLines,
} from "@/cli/display/statusline/panels";
import type { ModContext, ModPanel } from "@/cli/mods/types";
import { Text } from "./Text";

const MAX_MOD_PANEL_LINES = 8;

export function ModPanelRow({
  panels,
  terminalWidth,
  placement,
  context,
}: {
  panels?: Record<string, ModPanel>;
  terminalWidth: number;
  placement: ModPanelPlacement;
  context: ModContext;
}) {
  const rowWidth = Math.max(0, terminalWidth - 1);
  if (rowWidth === 0) return null;

  const lines = getPlacedModPanels(panels ?? {}, placement)
    .flatMap((panel) => renderModPanelLines(panel, rowWidth, context))
    .slice(0, MAX_MOD_PANEL_LINES);
  if (lines.length === 0) return null;

  return (
    <Box width={rowWidth} flexDirection="column">
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: panel content is caller-owned text
        <Text key={index}>{truncateToWidth(line || " ", rowWidth)}</Text>
      ))}
    </Box>
  );
}
