import { type Component, ScrollView, VStack } from "@earendil-works/pi-tui";
export function transcriptMinRows(rows: number) {
  return rows >= 16 ? 4 : 2;
}
export function slotBudget(rows: number, reserved: number) {
  const available = rows - transcriptMinRows(rows) - reserved;
  const preferred = Math.max(8, Math.floor(rows * 0.6));
  return Math.max(3, Math.min(available, preferred));
}
export function createChatLayout(document: Component, ...dock: Component[]) {
  const root = new VStack();
  root.addChild(new ScrollView(document, { follow: "end", primary: true }), {
    basis: 0,
    grow: 1,
    minSize: 1,
  });
  for (const component of dock) root.addChild(component);
  return root;
}
