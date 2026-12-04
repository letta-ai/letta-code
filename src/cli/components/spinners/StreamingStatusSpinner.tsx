import { memo } from "react";
import stringWidth from "string-width";
import { colors } from "@/cli/components/colors.js";
import { Text } from "@/cli/components/Text";
import { useAnimation } from "@/cli/contexts/AnimationContext.js";
import {
  BRAILLE_ANIMATIONS,
  type BrailleAnimationKey,
  resolveAnimationKey,
} from "@/cli/helpers/spinner-animations";
import { useFrameCycle } from "./use-frame-cycle.js";

interface StreamingStatusSpinnerProps {
  color?: string;
  animation?: BrailleAnimationKey;
  tier?: number;
  streamSeed?: number;
  width?: number;
  marginRight?: number;
}

export const StreamingStatusSpinner = memo(
  ({
    color = colors.status.processing,
    animation,
    tier,
    streamSeed = 0,
    width = 1,
    marginRight = 0,
  }: StreamingStatusSpinnerProps) => {
    const { shouldAnimate } = useAnimation();
    const animationKey = resolveAnimationKey(animation, tier, streamSeed);
    const { frames, intervalMs } = BRAILLE_ANIMATIONS[animationKey];

    const frameIndex = useFrameCycle(frames, intervalMs, shouldAnimate);
    const frame = frames[frameIndex] ?? frames[0] ?? "·";

    const frameWidth = stringWidth(frame);
    const targetWidth = Math.max(1, width);
    const totalPadding = Math.max(0, targetWidth - frameWidth);
    const leftPadding = Math.floor(totalPadding / 2);
    const rightPadding = totalPadding - leftPadding;
    const paddedFrame =
      " ".repeat(leftPadding) + frame + " ".repeat(rightPadding);

    const output = paddedFrame + " ".repeat(Math.max(0, marginRight));

    return <Text color={color}>{output}</Text>;
  },
);

StreamingStatusSpinner.displayName = "StreamingStatusSpinner";
