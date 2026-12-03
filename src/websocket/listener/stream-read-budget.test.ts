import { expect, test } from "bun:test";
import { StreamReadBudget } from "./stream-read-budget";

test("ready streams yield the loop and a hot reader rejoins behind waiting peers", async () => {
  const budget = new StreamReadBudget();
  const order: string[] = [];
  const readers = Array.from({ length: 32 }, async (_, i) => {
    const permission = budget.enter();
    if (permission) await permission;
    order.push(String(i));
    if (i === 8) {
      await budget.enter();
      order.push("next chunk");
    }
  });
  expect(order.length).toBeGreaterThan(0);
  expect(order.length).toBeLessThan(8);
  await Promise.all(readers);
  expect(order).toEqual([
    ...Array.from({ length: 32 }, (_, i) => String(i)),
    "next chunk",
  ]);
});
