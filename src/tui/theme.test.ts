import { expect, test } from "bun:test";
import { PALETTE } from "./theme";

test("light palette secondary text and diff text meet WCAG AA", () => {
  const luminance = (hex: string) => {
    const channels = [1, 3, 5]
      .map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return channels.reduce(
      (y, c, i) => y + c * ([0.2126, 0.7152, 0.0722][i] ?? 0),
      0,
    );
  };
  for (const token of ["faint", "muted", "success", "warning"] as const) {
    for (const bg of ["#ffffff", PALETTE.successBg[1]])
      expect(
        (luminance(bg) + 0.05) / (luminance(PALETTE[token][1]) + 0.05),
      ).toBeGreaterThanOrEqual(4.5);
  }
});
