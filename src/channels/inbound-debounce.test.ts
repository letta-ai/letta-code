import { beforeEach, describe, expect, test } from "bun:test";
import { createInboundDebouncer } from "@/channels/inbound-debounce";

type Item = { key: string | null; value: string };

function defer<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

describe("createInboundDebouncer", () => {
  let flushed: string[][];

  beforeEach(() => {
    flushed = [];
  });

  test("different keys do not merge", async () => {
    const debouncer = createInboundDebouncer<Item>({
      debounceMs: 20,
      buildKey: (item) => item.key,
      onFlush: async (items) => {
        flushed.push(items.map((i) => i.value));
      },
    });

    await debouncer.enqueue({ key: "a", value: "a1" });
    await debouncer.enqueue({ key: "b", value: "b1" });
    await debouncer.enqueue({ key: "a", value: "a2" });
    await sleep(50);
    const sorted = flushed.map((batch) => [...batch].sort()).sort();
    expect(sorted).toEqual([["a1", "a2"], ["b1"]]);
  });

  test("shouldDebounce false flushes immediately but preserves same-key ordering", async () => {
    const blocker = defer<void>();
    const flushOrder: string[] = [];
    const debouncer = createInboundDebouncer<Item>({
      debounceMs: 25,
      buildKey: (item) => item.key,
      shouldDebounce: (item) => !item.value.startsWith("immediate"),
      onFlush: async (items) => {
        for (const item of items) {
          if (item.value === "a") {
            await blocker.promise;
          }
          flushOrder.push(item.value);
        }
      },
    });

    const bufferedDispatch = debouncer.enqueue({ key: "k", value: "a" });
    const immediate = debouncer.enqueue({ key: "k", value: "immediate-1" });
    await sleep(10);
    expect(flushOrder).toEqual([]);
    blocker.resolve();
    await sleep(60);
    await bufferedDispatch;
    await immediate;
    expect(flushOrder).toEqual(["a", "immediate-1"]);
  });

  test("immediate deliveries block later immediate and buffered work only on their own key", async () => {
    const blocker = defer();
    const debouncer = createInboundDebouncer<Item>({
      debounceMs: 1000,
      buildKey: (item) => item.key,
      shouldDebounce: (item) => item.value === "buffered",
      onFlush: async (items) => {
        if (items[0]?.value === "first") await blocker.promise;
        flushed.push(items.map((item) => item.value));
      },
    });

    const first = debouncer.enqueue({ key: "a", value: "first" });
    const second = debouncer.enqueue({ key: "a", value: "second" });
    await debouncer.enqueue({ key: "a", value: "buffered" });
    const buffered = debouncer.flushKey("a");
    await debouncer.enqueue({ key: "b", value: "other" });
    blocker.resolve();
    await Promise.all([first, second, buffered]);
    expect(flushed).toEqual([["other"], ["first"], ["second"], ["buffered"]]);
  });

  test("maxTrackedKeys saturation falls back to immediate keyed work", async () => {
    const debouncer = createInboundDebouncer<Item>({
      debounceMs: 1000,
      maxTrackedKeys: 2,
      buildKey: (item) => item.key,
      onFlush: async (items) => {
        flushed.push(items.map((i) => i.value));
      },
    });

    await debouncer.enqueue({ key: "a", value: "a1" });
    await debouncer.enqueue({ key: "b", value: "b1" });
    expect(flushed).toEqual([]);
    await debouncer.enqueue({ key: "c", value: "c1" });
    await flushMicrotasks();
    expect(flushed).toEqual([["c1"]]);
  });
});
