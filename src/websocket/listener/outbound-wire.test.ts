import { describe, expect, jest, spyOn, test } from "bun:test";
import WebSocket from "ws";
import {
  closeOutboundTransportQueue,
  enqueueOutboundFrame,
  getOutboundQueueStats,
  OUTBOUND_QUEUE_LIMITS,
  type OutboundFrame,
  type OutboundFrameClass,
} from "@/websocket/listener/outbound-wire";
import { safeSocketSend } from "@/websocket/listener/socket-send";
import type { ListenerTransport } from "@/websocket/listener/transport";

function makeLocalTransport(options?: { bufferedAmount?: number }) {
  const sent: string[] = [];
  const transport = {
    kind: "local" as const,
    bufferedAmount: options?.bufferedAmount ?? 0,
    isOpen: () => true,
    send: (data: string) => {
      sent.push(data);
    },
  };
  return { transport: transport as ListenerTransport, sent, raw: transport };
}

function makeWsTransport(options?: {
  bufferedAmount?: number;
  bufferedAmountAfterSend?: number;
}) {
  const sent: string[] = [];
  let terminated = false;
  const transport = {
    readyState: WebSocket.OPEN,
    bufferedAmount: options?.bufferedAmount ?? 0,
    send: (data: string) => {
      sent.push(data);
      if (options?.bufferedAmountAfterSend !== undefined) {
        transport.bufferedAmount = options.bufferedAmountAfterSend;
      }
    },
    terminate: () => {
      terminated = true;
    },
  };
  return {
    transport: transport as unknown as ListenerTransport,
    sent,
    raw: transport,
    wasTerminated: () => terminated,
  };
}

function frame(
  label: string,
  frameClass: OutboundFrameClass,
  options?: Partial<OutboundFrame>,
): OutboundFrame {
  return {
    typeLabel: label,
    frameClass,
    build: () => ({ payload: label, perfKey: label }),
    ...options,
  };
}

describe("outbound wire queue", () => {
  test("control response overflow disconnects the peer and settles queued replies", async () => {
    const { transport, wasTerminated } = makeWsTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });
    const pending = enqueueOutboundFrame(
      transport,
      frame("backlog", "critical", {
        bytes: OUTBOUND_QUEUE_LIMITS.SCOPE_BYTES,
      }),
    );
    const response = { type: "command_response", text: "x".repeat(8192) };
    for (let i = 0; i < 7; i++) {
      expect(
        safeSocketSend(transport as WebSocket, response, "test", "test"),
      ).toBe(true);
    }

    expect(
      safeSocketSend(transport as WebSocket, response, "test", "test"),
    ).toBe(false);
    expect(wasTerminated()).toBe(true);
    expect(await pending.settlement).toBe("dropped");
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
  });

  test("backlogged file replies share bounded credit and leave ordinary frames writable", () => {
    const { transport } = makeLocalTransport();
    const fileReply = frame("read_file_response", "critical", {
      control: true,
      bytes: OUTBOUND_QUEUE_LIMITS.BASE64_REPLY_BYTES,
      ready: new Promise<void>(() => {}),
    });
    const first = enqueueOutboundFrame(transport, fileReply);
    expect(first.accepted).toBe(true);
    expect(enqueueOutboundFrame(transport, fileReply).accepted).toBe(false);
    expect(
      enqueueOutboundFrame(transport, frame("status", "status")).accepted,
    ).toBe(true);
    expect(getOutboundQueueStats(transport).queuedBytes).toBe(
      OUTBOUND_QUEUE_LIMITS.BASE64_REPLY_BYTES + 1,
    );
    first.cancel();
    expect(getOutboundQueueStats(transport).queuedBytes).toBe(0);
    const next = enqueueOutboundFrame(transport, fileReply);
    expect(next.accepted).toBe(true);
    next.cancel();
  });

  test("a terminal snapshot cannot overtake the failure it follows", () => {
    const { transport, sent, raw } = makeLocalTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });
    enqueueOutboundFrame(
      transport,
      frame("processing", "status", {
        coalesceKey: "loop",
      }),
    );
    enqueueOutboundFrame(transport, frame("failure", "critical"));
    enqueueOutboundFrame(
      transport,
      frame("idle", "status", {
        coalesceKey: "loop",
      }),
    );
    raw.bufferedAmount = 0;
    enqueueOutboundFrame(transport, frame("flush", "critical"));
    expect(sent).toEqual(["failure", "idle", "flush"]);
  });

  test("sends synchronously in order while the socket is healthy", () => {
    const { transport, sent } = makeLocalTransport();

    enqueueOutboundFrame(transport, frame("a", "critical"));
    enqueueOutboundFrame(transport, frame("b", "critical"));
    enqueueOutboundFrame(transport, frame("c", "status"));

    expect(sent).toEqual(["a", "b", "c"]);
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
  });

  test("build runs at drain time and a null build skips the frame", () => {
    const { transport, sent } = makeLocalTransport();
    let built = 0;

    enqueueOutboundFrame(transport, {
      typeLabel: "skipped",
      frameClass: "critical",
      build: () => {
        built += 1;
        return null;
      },
    });
    enqueueOutboundFrame(transport, frame("kept", "critical"));

    expect(built).toBe(1);
    expect(sent).toEqual(["kept"]);
  });

  test("pauses above the high watermark and resumes via the drain poll", async () => {
    const { transport, sent, raw } = makeLocalTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });

    enqueueOutboundFrame(transport, frame("queued", "critical"));
    expect(sent).toEqual([]);
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(1);

    raw.bufferedAmount = 0;
    await new Promise((resolve) =>
      setTimeout(resolve, OUTBOUND_QUEUE_LIMITS.DRAIN_POLL_MS + 20),
    );
    expect(sent).toEqual(["queued"]);
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
  });

  test("the drain poll keeps the event loop alive only while receipts await a write", async () => {
    const { transport, raw } = makeWsTransport({
      bufferedAmountAfterSend:
        OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });
    const timeouts = spyOn(globalThis, "setTimeout");
    try {
      expect(
        enqueueOutboundFrame(transport, frame("first", "critical")).sent,
      ).toBe(true);
      const scheduled = timeouts.mock.results.at(-1);
      if (scheduled?.type !== "return")
        throw new Error("Expected a drain poll");
      const poll = scheduled.value;
      expect(poll.hasRef()).toBe(false);

      const cancelled = enqueueOutboundFrame(
        transport,
        frame("cancelled", "critical"),
      );
      expect(poll.hasRef()).toBe(true);
      cancelled.cancel();
      expect(poll.hasRef()).toBe(false);

      const pending = enqueueOutboundFrame(
        transport,
        frame("next", "critical"),
      );
      expect(poll.hasRef()).toBe(true);
      raw.bufferedAmount = 0;
      await expect(pending.settlement).resolves.toBe("sent");
    } finally {
      closeOutboundTransportQueue(transport);
      timeouts.mockRestore();
    }
  });

  test.each([true, false])(
    "a large frame has a bounded slow-link drain budget (drains=%s)",
    async (drains) => {
      jest.useFakeTimers();
      const { transport, raw, wasTerminated } = makeWsTransport({
        bufferedAmountAfterSend: 24 * 1024 * 1024,
      });
      try {
        enqueueOutboundFrame(
          transport,
          frame("read_file_response", "critical"),
        );
        const next = enqueueOutboundFrame(transport, frame("next", "critical"));
        jest.advanceTimersByTime(6_000);
        expect(wasTerminated()).toBe(false);
        if (drains) raw.bufferedAmount = 0;
        jest.advanceTimersByTime(drains ? 50 : 120_000);
        expect(wasTerminated()).toBe(!drains);
        expect(await next.settlement).toBe(drains ? "sent" : "dropped");
      } finally {
        closeOutboundTransportQueue(transport);
        jest.useRealTimers();
      }
    },
  );

  test("only completed polls without byte progress count toward a stall", async () => {
    jest.useFakeTimers();
    const { transport, raw, wasTerminated } = makeWsTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES + 1,
    });
    try {
      const receipt = enqueueOutboundFrame(
        transport,
        frame("pending", "critical"),
      );
      jest.setSystemTime(Date.now() + 60_000);
      const { DRAIN_POLL_MS, STALL_POLLS } = OUTBOUND_QUEUE_LIMITS;
      jest.advanceTimersByTime((STALL_POLLS - 1) * DRAIN_POLL_MS);
      raw.bufferedAmount--;
      jest.advanceTimersByTime(DRAIN_POLL_MS * STALL_POLLS);
      expect(wasTerminated()).toBe(false);
      jest.advanceTimersByTime(DRAIN_POLL_MS);
      expect(wasTerminated()).toBe(true);
      expect(await receipt.settlement).toBe("dropped");
    } finally {
      jest.useRealTimers();
    }
  });

  test("coalesces status frames latest-wins per key while queued", async () => {
    const { transport, sent, raw } = makeLocalTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });

    enqueueOutboundFrame(transport, {
      ...frame("loop:v1", "status"),
      coalesceKey: "update_loop_status:agent:conv",
    });
    enqueueOutboundFrame(transport, frame("delta:1", "critical"));
    enqueueOutboundFrame(transport, {
      ...frame("loop:v2", "status"),
      coalesceKey: "update_loop_status:agent:conv",
    });
    enqueueOutboundFrame(transport, {
      ...frame("device:v1", "status"),
      coalesceKey: "update_device_status:agent:conv",
    });

    expect(getOutboundQueueStats(transport).queuedFrames).toBe(3);

    raw.bufferedAmount = 0;
    await new Promise((resolve) =>
      setTimeout(resolve, OUTBOUND_QUEUE_LIMITS.DRAIN_POLL_MS + 20),
    );
    expect(sent).toEqual(["delta:1", "loop:v2", "device:v1"]);
  });

  test("a flooded scope cannot consume a neighbor's queue or terminate the socket", async () => {
    const { transport, sent, raw, wasTerminated } = makeWsTransport({
      bufferedAmount: 1024 * 1024,
    });
    const receipts = [];
    for (let i = 0; i < 2048; i++)
      receipts.push(
        enqueueOutboundFrame(
          transport,
          frame(i.toString(), "critical", { scope: "flood", bytes: 8192 }),
        ),
      );
    expect(receipts.filter((r) => r.accepted)).toHaveLength(
      OUTBOUND_QUEUE_LIMITS.MAX_QUEUED_FRAMES,
    );
    expect(await receipts.at(-1)?.settlement).toBe("dropped");
    const healthy = enqueueOutboundFrame(
      transport,
      frame("healthy", "critical", { scope: "healthy", bytes: 1024 }),
    );
    raw.bufferedAmount = 0;
    expect(await healthy.settlement).toBe("sent");
    expect(sent.indexOf("healthy")).toBeLessThan(10);
    expect(wasTerminated()).toBe(false);
    await Promise.all(receipts.map((r) => r.settlement));
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
    expect(sent.filter((x) => x !== "healthy")).toEqual(
      Array.from({ length: OUTBOUND_QUEUE_LIMITS.MAX_QUEUED_FRAMES }, (_, i) =>
        i.toString(),
      ),
    );
  });

  test("a gated head blocks its own replies while unrelated control and data progress", async () => {
    const { transport, sent } = makeWsTransport();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    enqueueOutboundFrame(
      transport,
      frame("terminal", "critical", { scope: "A", ready }),
    );
    enqueueOutboundFrame(
      transport,
      frame("reply", "critical", { scope: "A", control: true }),
    );
    enqueueOutboundFrame(
      transport,
      frame("control", "critical", { scope: "B", control: true }),
    );
    enqueueOutboundFrame(transport, frame("delta", "critical", { scope: "C" }));
    expect(sent).toEqual(["control", "delta"]);
    release();
    await ready;
    expect(sent).toEqual(["control", "delta", "terminal", "reply"]);
  });

  test("a large final write may drain without losing the physical socket", () => {
    const { transport, sent, wasTerminated } = makeWsTransport({
      bufferedAmountAfterSend: 33 * 1024 * 1024,
    });
    enqueueOutboundFrame(transport, frame("final", "critical"));
    expect(sent).toEqual(["final"]);
    expect(wasTerminated()).toBe(false);
  });

  test("clears the backlog when the transport closes", async () => {
    let open = true;
    const sent: string[] = [];
    const transport = {
      kind: "local" as const,
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
      isOpen: () => open,
      send: (data: string) => {
        sent.push(data);
      },
    } as ListenerTransport;

    const receipt = enqueueOutboundFrame(
      transport,
      frame("stranded", "critical"),
    );
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(1);

    open = false;
    await new Promise((resolve) =>
      setTimeout(resolve, OUTBOUND_QUEUE_LIMITS.DRAIN_POLL_MS + 20),
    );
    expect(sent).toEqual([]);
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
    await expect(receipt.settlement).resolves.toBe("dropped");
  });

  test("cancelling a queued critical frame settles and removes it", async () => {
    const { transport } = makeLocalTransport({
      bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    });
    const receipt = enqueueOutboundFrame(
      transport,
      frame("cancelled", "critical"),
    );
    receipt.cancel();
    await expect(receipt.settlement).resolves.toBe("dropped");
    expect(getOutboundQueueStats(transport).queuedFrames).toBe(0);
  });

  test("a throwing send kills the queue instead of skipping a frame", () => {
    const sent: string[] = [];
    let sendErrors = 0;
    const transport = {
      kind: "local" as const,
      bufferedAmount: 0,
      isOpen: () => true,
      send: (data: string) => {
        if (data === "boom") throw new Error("send failed");
        sent.push(data);
      },
    } as ListenerTransport;

    enqueueOutboundFrame(transport, {
      ...frame("boom", "critical"),
      onSendError: () => {
        sendErrors += 1;
      },
    });
    enqueueOutboundFrame(transport, frame("after", "critical"));

    expect(sendErrors).toBe(1);
    expect(sent).toEqual([]);
    expect(getOutboundQueueStats(transport).killed).toBe(true);
  });
});

test("backlogged data scopes share bytes and control traffic yields within four frames", async () => {
  const { transport, raw, sent } = makeLocalTransport({
    bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
  });
  const receipts = [];
  const quantum = OUTBOUND_QUEUE_LIMITS.QUANTUM;
  for (const [scope, count, bytes] of [
    ["large", 32, quantum],
    ["small", 128, quantum / 4],
    ["control", 128, 512],
  ] as const) {
    for (let i = 0; i < count; i++)
      receipts.push(
        enqueueOutboundFrame(
          transport,
          frame(scope, "critical", {
            scope,
            bytes,
            control: scope === "control",
          }),
        ),
      );
  }
  raw.bufferedAmount = 0;
  await Promise.all(receipts.map((r) => r.settlement));
  let large = 0,
    small = 0,
    burst = 0;
  for (const scope of sent) {
    if (scope === "control") burst++;
    else {
      burst = 0;
      if (scope === "large") large += quantum;
      else small += quantum / 4;
    }
    if (large < 32 * quantum && small < 32 * quantum) {
      expect(Math.abs(large - small)).toBeLessThanOrEqual(quantum);
      expect(burst).toBeLessThanOrEqual(4);
    }
  }
  expect(large).toBe(small);
});
