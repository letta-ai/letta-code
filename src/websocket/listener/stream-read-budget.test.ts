import { expect, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { StreamReadBudget } from "./stream-read-budget";

test("cheap chunks can keep reading until the wall-clock slice expires", async () => {
  let now = 0;
  const budget = new StreamReadBudget(() => now);
  for (let i = 0; i < 1000; i++) expect(budget.enter()).toBeUndefined();
  now += 3;
  const waiting = budget.enter();
  expect(waiting).toBeInstanceOf(Promise);
  await waiting;
  expect(budget.enter()).toBeUndefined();
});

test("reader work spends the slice and a hot reader rejoins behind waiting peers", async () => {
  let now = 0;
  const budget = new StreamReadBudget(() => now);
  budget.enter();
  now += 3;
  const order: number[] = [];
  const readers = Array.from({ length: 6 }, async (_, i) => {
    await budget.enter();
    order.push(i);
    now++;
    if (i === 0) {
      await budget.enter();
      order.push(6);
    }
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  await nextTurn();
  expect(order).toEqual([0, 1]);
  await Promise.all(readers);
  expect(order).toEqual([0, 1, 2, 3, 4, 5, 6]);
});
