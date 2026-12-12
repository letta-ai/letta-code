import chalk from "chalk";
import { memo } from "react";
import { formatShimmer } from "@/cli/helpers/shimmer";
import { colors } from "./colors.js";
import { Text } from "./Text";

interface ShimmerTextProps {
  color?: string;
  shimmerColor?: string;
  boldPrefix?: string;
  message: string;
  shimmerOffset: number;
  wrap?:
    | "wrap"
    | "truncate"
    | "truncate-start"
    | "truncate-middle"
    | "truncate-end";
}

export const ShimmerText = memo(function ShimmerText({
  color = colors.status.processing,
  shimmerColor = colors.status.processingShimmer,
  boldPrefix,
  message,
  shimmerOffset,
  wrap,
}: ShimmerTextProps) {
  const formatted = formatShimmer(
    boldPrefix ?? "",
    message,
    shimmerOffset,
    color,
    shimmerColor,
    (text, hex, bold) => {
      const styled = chalk.hex(hex)(text);
      return bold ? chalk.bold(styled) : styled;
    },
  );
  return <Text wrap={wrap}>{formatted}</Text>;
});
