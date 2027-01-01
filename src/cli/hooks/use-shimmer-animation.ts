import { useEffect, useRef, useState } from "react";
import type { PhaseVisual } from "@/cli/helpers/phase-visuals";
import {
  SHIMMER_OFFSCREEN,
  type ShimmerFrame,
  startShimmer,
} from "@/cli/helpers/shimmer";
export type ShimmerAnimation = ShimmerFrame;
export function useShimmerAnimation({
  active,
  textLength,
  phaseVisual,
}: {
  active: boolean;
  textLength: number;
  phaseVisual: PhaseVisual;
}): ShimmerAnimation {
  const position = useRef(SHIMMER_OFFSCREEN);
  const [frame, setFrame] = useState({
    offset: SHIMMER_OFFSCREEN,
    baseColor: phaseVisual.baseColor,
  });
  useEffect(() => {
    if (active)
      return startShimmer(phaseVisual, textLength, position, setFrame);
    position.current = SHIMMER_OFFSCREEN;
    setFrame({ offset: SHIMMER_OFFSCREEN, baseColor: phaseVisual.baseColor });
    return undefined;
  }, [active, textLength, phaseVisual]);
  return frame;
}
