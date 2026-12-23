import stringWidth from "string-width";
import stripAnsi from "strip-ansi";

const OSC8 = "\x1b]8;;";
const ST = "\x1b\\";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function truncateStatuslineText(value: string, width: number): string {
  return truncateWithSuffix(value, width, width > 3 ? "..." : "");
}

export function visibleWidth(value: string): number {
  return stringWidth(value);
}

export function truncateToWidth(value: string, width: number): string {
  return truncateWithSuffix(value, width, "…");
}

function truncateWithSuffix(
  value: string,
  width: number,
  suffix: string,
): string {
  if (width <= 0) return "";
  if (visibleWidth(value) <= width) return value;
  const budget = width - visibleWidth(suffix);
  let out = "";
  let used = 0;
  for (const { segment } of graphemes.segment(stripAnsi(value))) {
    const w = stringWidth(segment);
    if (used + w > budget) break;
    out += segment;
    used += w;
  }
  return out + suffix;
}

export function row(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  const rightWidth = visibleWidth(right);
  if (rightWidth >= width) return truncateToWidth(right, width);
  const leftBudget = width - rightWidth;
  const fittedLeft =
    visibleWidth(left) > leftBudget ? truncateToWidth(left, leftBudget) : left;
  const gap = Math.max(0, leftBudget - visibleWidth(fittedLeft));
  return `${fittedLeft}${" ".repeat(gap)}${right}`;
}

export function columns(parts: string[], width: number): string {
  const items = parts.filter((part) => part.length > 0);
  if (items.length === 0) return "";
  const first = items[0] ?? "";
  const second = items[1] ?? "";
  if (items.length === 1) return truncateToWidth(first, width);
  if (items.length === 2) return row(first, second, width);
  const totalContent = items.reduce((sum, part) => sum + visibleWidth(part), 0);
  const gaps = items.length - 1;
  const spare = Math.max(gaps, width - totalContent);
  const base = Math.floor(spare / gaps);
  let extra = spare - base * gaps;
  let result = first;
  for (let i = 1; i < items.length; i += 1) {
    const pad = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    result += " ".repeat(pad) + items[i];
  }
  return truncateToWidth(result, width);
}

export function link(label: string, url: string): string {
  if (!url) return label;
  return `${OSC8}${url}${ST}${label}${OSC8}${ST}`;
}
