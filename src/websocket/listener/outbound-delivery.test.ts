import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  awaitOrderedOutboundDeliveries,
  type OutboundMessageDelivery,
} from "./outbound-delivery";
import {
  enqueueOutboundFrame,
  OUTBOUND_QUEUE_LIMITS,
  type OutboundFrameSettlement,
} from "./outbound-wire";

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

test("a definite drop sleeps until a same-ID generation replaces the owner", async () => {
  const first = {};
  let generation = first;
  const cancel = mock(() => {});
  const replayTo = mock(
    (): OutboundMessageDelivery => ({
      receipts: [
        {
          connectionId: "client",
          generation,
          settlement: Promise.resolve("sent"),
          cancel,
        },
      ],
      replayTo,
    }),
  );
  const work = awaitOrderedOutboundDeliveries({
    deliveries: [
      {
        receipts: [
          {
            connectionId: "client",
            generation,
            settlement: Promise.resolve("dropped"),
            cancel,
          },
        ],
        replayTo,
      },
    ],
    getOwnerId: () => "client",
    getGeneration: () => generation,
    shouldInterrupt: () => false,
    ownerWaitTimeoutMs: 1000,
  });
  await nextTurn();
  jest.advanceTimersByTime(110);
  expect(replayTo).not.toHaveBeenCalled();
  generation = {};
  jest.advanceTimersByTime(50);
  expect(await work).toBe("sent");
  expect(replayTo).toHaveBeenCalledTimes(1);
});

test("permanent builder failure settles with one attempt and releases its receipts", async () => {
  let attempts = 0;
  const cancel = mock(() => {});
  const replayTo = (): OutboundMessageDelivery => {
    attempts++;
    if (attempts > 3) throw new Error("receipt replay loop");
    return {
      receipts: [
        {
          connectionId: "owner",
          settlement: Promise.resolve("dropped"),
          cancel,
        },
      ],
      replayTo,
    };
  };
  const result = awaitOrderedOutboundDeliveries({
    deliveries: [replayTo()],
    getOwnerId: () => "owner",
    shouldInterrupt: () => false,
    ownerWaitTimeoutMs: 20,
  });
  await nextTurn();
  jest.advanceTimersByTime(50);
  expect(await result).toBe("interrupted");
  expect(attempts).toBe(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("new credit retries only the dropped receipt in an ordered pair", async () => {
  let credit = false;
  const cancel = () => {};
  const replayTo = mock(
    (): OutboundMessageDelivery => ({
      receipts: [
        { connectionId: "owner", settlement: Promise.resolve("sent"), cancel },
      ],
      replayTo,
    }),
  );
  const work = awaitOrderedOutboundDeliveries({
    deliveries: [
      {
        receipts: [
          {
            connectionId: "owner",
            settlement: Promise.resolve("sent"),
            cancel,
          },
        ],
        replayTo,
      },
      {
        receipts: [
          {
            connectionId: "owner",
            settlement: Promise.resolve("dropped"),
            writable: () => credit,
            cancel,
          },
        ],
        replayTo,
      },
    ],
    getOwnerId: () => "owner",
    shouldInterrupt: () => false,
  });
  await nextTurn();
  jest.advanceTimersByTime(60);
  expect(replayTo).not.toHaveBeenCalled();
  credit = true;
  jest.advanceTimersByTime(50);
  expect(await work).toBe("sent");
  expect(replayTo).toHaveBeenCalledTimes(1);
});

test("handoff reuses a receipt already delivered to a different subscriber", async () => {
  let owner = "a";
  const replayTo = mock((): OutboundMessageDelivery => {
    throw new Error("duplicate delivery");
  });
  const a = {},
    b = {};
  const delivery: OutboundMessageDelivery = {
    receipts: [
      {
        connectionId: "a",
        generation: a,
        settlement: Promise.resolve("dropped"),
        cancel() {},
      },
      {
        connectionId: "b",
        generation: b,
        settlement: Promise.resolve("sent"),
        cancel() {},
      },
    ],
    replayTo,
  };
  const work = awaitOrderedOutboundDeliveries({
    deliveries: [delivery],
    getOwnerId: () => owner,
    getGeneration: (id) => (id === "a" ? a : b),
    shouldInterrupt: () => false,
  });
  await nextTurn();
  owner = "b";
  jest.advanceTimersByTime(50);
  expect(await work).toBe("sent");
  expect(replayTo).not.toHaveBeenCalled();
});

test.each([false, true])(
  "an A to B to A handoff sends each item once per generation (replacement=%s)",
  async (replaceA) => {
    let owner = "a";
    const generations = new Map([
      ["a", {}],
      ["b", {}],
    ]);
    let lastWritable = false;
    const sent: string[] = [];
    const attempted: string[] = [];
    function item(name: string): OutboundMessageDelivery {
      function replayTo(id: string): OutboundMessageDelivery {
        const label = `${id}:${name}`;
        attempted.push(label);
        const receipt = Promise.withResolvers<OutboundFrameSettlement>();
        if (name === "first" || lastWritable) {
          sent.push(label);
          receipt.resolve("sent");
        }
        return {
          receipts: [
            {
              connectionId: id,
              generation: generations.get(id),
              settlement: receipt.promise,
              cancel: () => receipt.resolve("dropped"),
            },
          ],
          replayTo,
        };
      }
      return { receipts: [], replayTo };
    }
    const work = awaitOrderedOutboundDeliveries({
      deliveries: [item("first"), item("last")],
      getOwnerId: () => owner,
      getGeneration: (id) => generations.get(id),
      shouldInterrupt: () => false,
    });
    await nextTurn();
    expect(attempted).toEqual(["a:first", "a:last"]);
    owner = "b";
    jest.advanceTimersByTime(50);
    await nextTurn();
    expect(attempted).toEqual(["a:first", "a:last", "b:first", "b:last"]);
    owner = "a";
    if (replaceA) generations.set(owner, {});
    lastWritable = true;
    jest.advanceTimersByTime(50);
    expect(await work).toBe("sent");
    expect(sent).toEqual([
      "a:first",
      "b:first",
      ...(replaceA ? ["a:first"] : []),
      "a:last",
    ]);
  },
);

test.each(["during subscription", "at the deadline"])(
  "a dropped receipt retries when credit returns %s",
  async (when) => {
    const cancel = () => {};
    let writable = false;
    const unsubscribe = mock(() => {});
    const replayTo = mock(
      (): OutboundMessageDelivery => ({
        receipts: [
          {
            connectionId: "owner",
            settlement: Promise.resolve("sent"),
            cancel,
          },
        ],
        replayTo,
      }),
    );
    const work = awaitOrderedOutboundDeliveries({
      deliveries: [
        {
          receipts: [
            {
              connectionId: "owner",
              settlement: Promise.resolve("dropped"),
              writable: () => writable,
              onCredit: () => {
                writable = when === "during subscription";
                return unsubscribe;
              },
              cancel,
            },
          ],
          replayTo,
        },
      ],
      getOwnerId: () => "owner",
      shouldInterrupt: () => false,
    });
    if (when === "at the deadline") {
      await nextTurn();
      jest.advanceTimersByTime(4999);
      expect(replayTo).not.toHaveBeenCalled();
      writable = true;
      jest.advanceTimersByTime(1);
    }
    await nextTurn();
    expect(replayTo).toHaveBeenCalledTimes(1);
    expect(await work).toBe("sent");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  },
);

test("returning scoped wire credit wakes one retry and removes the subscription", async () => {
  const transport = {
    kind: "local" as const,
    bufferedAmount: 0,
    isOpen: () => true,
    send: mock(() => {}),
  };
  const frame = {
    typeLabel: "data",
    scope: "lane",
    frameClass: "critical" as const,
    bytes: 256,
    build: () => ({ payload: "delta", perfKey: "delta" }),
  };
  const held = enqueueOutboundFrame(transport, {
    ...frame,
    bytes: OUTBOUND_QUEUE_LIMITS.SCOPE_BYTES,
    ready: new Promise<void>(() => {}),
  });
  let watching!: () => void;
  const subscribed = new Promise<void>((resolve) => {
    watching = resolve;
  });
  const unwatched = mock(() => {});
  const first = enqueueOutboundFrame(transport, frame);
  const replayTo = mock(
    (): OutboundMessageDelivery => ({
      receipts: [
        { ...enqueueOutboundFrame(transport, frame), connectionId: "owner" },
      ],
      replayTo,
    }),
  );
  try {
    expect(first.accepted).toBe(false);
    const result = awaitOrderedOutboundDeliveries({
      deliveries: [
        {
          replayTo,
          receipts: [
            {
              ...first,
              connectionId: "owner",
              onCredit(wake) {
                const off = first.onCredit!(wake);
                watching();
                return () => {
                  off();
                  unwatched();
                };
              },
            },
          ],
        },
      ],
      getOwnerId: () => "owner",
      shouldInterrupt: () => false,
    });
    await subscribed;
    held.cancel();
    expect(await result).toBe("sent");
    expect(replayTo).toHaveBeenCalledTimes(1);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(unwatched).toHaveBeenCalledTimes(1);
  } finally {
    held.cancel();
  }
});
