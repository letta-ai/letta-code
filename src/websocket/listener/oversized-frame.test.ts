import { expect, spyOn, test } from "bun:test";
import WebSocket from "ws";
import { rejectOversizedFrame } from "./oversized-frame";
import { MAX_INBOUND_FRAME_BYTES } from "./wire-json";

test("oversized fragmented frames correlate only bounded top-level fields across escapes and UTF-8 splits", () => {
  const writes: string[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: (payload: string) => writes.push(payload),
  } as unknown as WebSocket;
  const parts = [
    Buffer.from('{"payload":{"request_id":"nested","text":"'),
    Buffer.alloc(MAX_INBOUND_FRAME_BYTES, "x"),
    Buffer.from("\\"),
    Buffer.from('",}"},"request_id":"r'),
    Buffer.from([0xc3]),
    Buffer.from([0xa9]),
    Buffer.from(
      '","runtime":{"agent_id":"agent","conversation_id":"conv"},"type":"input"}',
    ),
  ];
  const parse = spyOn(JSON, "parse");
  try {
    expect(rejectOversizedFrame(socket, parts)).toBe(true);
    expect(parse.mock.calls.every(([text]) => text.length < 1024)).toBe(true);
  } finally {
    parse.mockRestore();
  }
  expect(writes.map((wire) => JSON.parse(wire))).toEqual([
    expect.objectContaining({
      type: "input_accepted",
      accepted: false,
      request_id: "ré",
      runtime: { agent_id: "agent", conversation_id: "conv" },
    }),
  ]);
});
