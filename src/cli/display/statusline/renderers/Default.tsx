import chalk from "chalk";
import type { ReactNode } from "react";
import { colors } from "@/cli/components/colors";
import { Box, Text } from "@/cli/display/DisplayComponents";
import {
  truncateStatuslineText,
  visibleWidth,
} from "@/cli/display/statusline/formatting";
import type { StatuslineUiContext } from "@/cli/display/statusline/types";
import type { ModContext } from "@/mods/types";

interface DefaultStatuslineParts {
  left: ReactNode;
  right: string;
  rightCore: string;
  rightWidth: number;
}

export function getDefaultStatuslineRightColumnWidth(
  context: ModContext,
  ui: StatuslineUiContext,
): number {
  const terminalWidth = context.terminalWidth ?? ui.rightColumnWidth;
  return Math.max(ui.rightColumnWidth, terminalWidth - 4);
}

export function buildDefaultStatuslineParts(
  context: ModContext,
  ui: StatuslineUiContext,
  rightColumnWidth = getDefaultStatuslineRightColumnWidth(context, ui),
): DefaultStatuslineParts {
  const indicatorWidth = ui.hasTemporaryModelOverride ? 2 : 0;
  const separatorWidth = 3;
  const availableTextWidth = Math.max(
    12,
    rightColumnWidth - separatorWidth - indicatorWidth,
  );
  const maxAgentWidth = Math.max(8, Math.floor(availableTextWidth * 0.4));
  const displayAgentName = truncateStatuslineText(
    context.agent.name || "Unnamed",
    maxAgentWidth,
  );
  const agentWidth = visibleWidth(displayAgentName);
  const maxModelWidth = Math.max(8, availableTextWidth - agentWidth);
  const displayModel = truncateStatuslineText(
    context.model.displayName ?? "unknown",
    maxModelWidth,
  );

  const rightWidth =
    agentWidth + separatorWidth + visibleWidth(displayModel) + indicatorWidth;
  const rightPrefixSpaces = Math.max(0, rightColumnWidth - rightWidth);

  const rightCoreParts: string[] = [];
  rightCoreParts.push(chalk.hex(colors.footer.agentName)(displayAgentName));
  rightCoreParts.push(chalk.dim(" · "));
  rightCoreParts.push(chalk.dim(displayModel));
  if (ui.hasTemporaryModelOverride) {
    rightCoreParts.push(chalk.dim(" "));
    rightCoreParts.push(chalk.yellow("▲"));
  }

  const rightCore = rightCoreParts.join("");
  const right = " ".repeat(rightPrefixSpaces) + rightCore;

  return {
    left: <Text> </Text>,
    right,
    rightCore,
    rightWidth,
  };
}

export function renderDefaultStatusline(
  context: ModContext,
  ui: StatuslineUiContext,
) {
  const rightColumnWidth = getDefaultStatuslineRightColumnWidth(context, ui);
  const parts = buildDefaultStatuslineParts(context, ui, rightColumnWidth);

  return (
    <Box flexDirection="row" marginBottom={1}>
      <Box flexGrow={1} paddingRight={1}>
        {parts.left}
      </Box>
      <Box
        flexDirection="column"
        alignItems="flex-end"
        width={rightColumnWidth}
        flexShrink={0}
      >
        <Text>{parts.right}</Text>
      </Box>
    </Box>
  );
}
