import {
  effectiveBaseColor,
  type PhaseVisual,
} from "@/cli/helpers/phase-visuals";

export type ShimmerFrame = { offset: number; baseColor: string };
export const SHIMMER_OFFSCREEN = -3;

export function startShimmer(
  visual: PhaseVisual,
  length: number,
  position: { current: number },
  paint: (frame: ShimmerFrame) => void,
) {
  const started = performance.now();
  let last = started;
  const tick = () => {
    const now = performance.now();
    const delta = (now - last) / visual.tickMs;
    last = now;
    const raw =
      position.current + (visual.direction === "ltr" ? delta : -delta);
    const cycle = length + 20; // Ten cells of travel beyond either end.
    position.current = ((((raw + 10) % cycle) + cycle) % cycle) - 10;
    paint({
      offset:
        visual.hasSweep === false
          ? SHIMMER_OFFSCREEN
          : Math.floor(position.current),
      baseColor: effectiveBaseColor(visual, now - started),
    });
  };
  tick();
  const timer = setInterval(tick, visual.tickMs);
  return () => clearInterval(timer);
}

export function formatShimmer(
  prefix: string,
  message: string,
  offset: number,
  base: string,
  highlight: string,
  paint: (text: string, color: string, bold: boolean) => string,
) {
  const name = prefix ? `${prefix} ` : "";
  const text = `${name}${message}…`;
  const start = Math.max(0, offset);
  const end = Math.max(start, offset + 3);
  const region = (from: number, to: number, color: string) =>
    paint(text.slice(from, Math.min(to, name.length)), color, true) +
    paint(text.slice(Math.max(from, name.length), to), color, false);
  return (
    region(0, start, base) +
    region(start, end, highlight) +
    region(end, text.length, base)
  );
}
