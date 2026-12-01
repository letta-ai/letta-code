import { type Component, ScrollView, VStack } from "@earendil-works/pi-tui";
import { theme } from "@/tui/theme";

export const QUEUE_MAX_ROWS = 3;
export const SLOT_MIN_ROWS = 3;

export function transcriptMinRows(rows: number): number {
  return rows >= 16 ? 4 : 2;
}

export function slotBudget(rows: number, reservedRows: number): number {
  const available = rows - transcriptMinRows(rows) - Math.max(0, reservedRows);
  const preferred = Math.max(8, Math.floor(rows * 0.6));
  return Math.max(SLOT_MIN_ROWS, Math.min(available, preferred));
}

export function createChatLayout(parts: {
  document: Component;
  queue: Component;
  status: Component;
  slot: Component;
  footer: Component;
}) {
  const transcript = new ScrollView(parts.document, {
    follow: "end",
    primary: true,
    overscroll: "chain",
    scrollbar: "auto",
    scrollbarTrackStyle: theme.faint,
    scrollbarThumbStyle: theme.dim,
  });
  const dock = new VStack([
    { component: parts.queue, shrink: 1, minSize: 0, maxSize: QUEUE_MAX_ROWS },
    { component: parts.status, shrink: 1, minSize: 0 },
    { component: parts.slot, shrink: 0, minSize: SLOT_MIN_ROWS },
    { component: parts.footer, shrink: 1, minSize: 0 },
  ]);
  const root = new VStack([
    {
      component: transcript,
      basis: 0,
      grow: 1,
      shrink: 1,
      minSize: 1,
    },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  return { transcript, dock, root };
}
