import { describe, expect, test } from "bun:test";
import WebSocket from "ws";
import {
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
