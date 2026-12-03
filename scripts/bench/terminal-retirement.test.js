import { expect, test } from "bun:test";
import {
  closeOutboundTransportQueue,
  enqueueOutboundFrame,
  OUTBOUND_QUEUE_LIMITS,
} from "@/websocket/listener/outbound-wire";
import {
  classifyOutboundFrame,
  isStreamChannelMessage,
} from "@/websocket/listener/protocol-outbound-routing";
import { safeSocketSend } from "@/websocket/listener/socket-send";
import { TerminalRetirement } from "./terminal-retirement.js";

const scopes = ["conv-a", "conv-b"].map((conversation_id) => ({
  agent_id: "agent-a",
  conversation_id,
}));
function readyFor({ runtime, teleport_id }) {
  return {
    type: "teleport_ready",
    runtime,
    teleport_id,
    success: true,
    event_seq: 1,
  };
}

test("a direct sync response overtakes a backpressured terminal, but the retirement marker exposes it", async () => {
  const check = new TerminalRetirement(2);
  const wire = [];
  const errors = [];
  const socket = {
    readyState: 1,
    bufferedAmount: OUTBOUND_QUEUE_LIMITS.HIGH_WATERMARK_BUFFERED_BYTES,
    send(raw) {
      const frame = JSON.parse(raw);
      wire.push(frame.type);
      try {
        check.observe(frame, 2, "control");
      } catch (error) {
        errors.push(error);
      }
    },
  };
  function queue(frame) {
    expect(isStreamChannelMessage(frame.type)).toBe(false);
    enqueueOutboundFrame(socket, {
      typeLabel: frame.type,
      frameClass: classifyOutboundFrame(frame),
      build: () => ({ payload: JSON.stringify(frame), perfKey: frame.type }),
    });
  }
  const work = {
    scopes,
    sync(runtime) {
      if (runtime === scopes[1])
        queue({ type: "turn_finished", runtime, idempotency_key: "retired" });
      safeSocketSend(
        socket,
        { type: "sync_response", runtime, success: true },
        "sync_response",
        "sync",
      );
      return { success: true, received: performance.now() };
    },
    relay: {
      send(request) {
        queue(readyFor(request));
        return true;
      },
    },
  };
  try {
    await expect(
      check.verify(work, (complete) => {
        if (complete()) return;
        expect(wire).toEqual(["sync_response", "sync_response"]);
        socket.bufferedAmount = 0;
        enqueueOutboundFrame(socket, {
          typeLabel: "drain",
          frameClass: "critical",
          build: () => null,
        });
        expect(complete()).toBe(true);
        if (errors.length) throw errors[0];
      }),
    ).rejects.toThrow(
      "Fully acknowledged terminal replayed after retirement: retired",
    );
    expect(wire).toEqual([
      "sync_response",
      "sync_response",
      "turn_finished",
      "teleport_ready",
      "teleport_ready",
    ]);
  } finally {
    closeOutboundTransportQueue(socket);
  }
});

test("requires a matching queued control marker for every scope on the replacement generation", async () => {
  const check = new TerminalRetirement(2);
  const markers = [];
  const work = {
    scopes,
    sync: () => ({ success: true, received: 0 }),
    relay: {
      send(request) {
        markers.push(readyFor(request));
        return true;
      },
    },
  };
  await check.verify(work, (complete) => {
    if (complete()) return;
    const [first, last] = markers;
    check.observe(first, 2, "control");
    check.observe(first, 2, "control");
    expect(() => check.observe(last, 2, "stream")).toThrow(
      "Invalid retirement marker",
    );
    expect(() => check.observe(last, 1, "control")).toThrow(
      "Invalid retirement marker",
    );
    expect(() =>
      check.observe({ ...last, runtime: first.runtime }, 2, "control"),
    ).toThrow("Invalid retirement marker");
    expect(complete()).toBe(false);
    check.observe(last, 2, "control");
    expect(complete()).toBe(true);
  });
});
