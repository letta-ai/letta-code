import { expect, spyOn, test } from "bun:test";
import { redactWsEventForLogging } from "@/websocket/ws-event-redaction";
import { decodeListenerFrame } from "./inbound-frame";
import { parseServerLifecycleMessage } from "./protocol-inbound";
import { summarizeV2Command } from "./protocol-logging";
import {
  MAX_INBOUND_FRAME_BYTES,
  parseListenerReadyMessage,
} from "./wire-json";

test("readiness, heartbeat, validation and dispatch share one parse per raw socket frame", () => {
  const scope = { agent_id: "agent", conversation_id: "conv" };
  const ready = {
    type: "listener_ready",
    connection_generation: "one",
    connection_attempt: 2,
  } as const;
  const pong = { type: "pong" } as const;
  const sync = { type: "sync", request_id: "read", runtime: scope } as const;
  const bytes = Buffer.from(JSON.stringify(sync));
  const frames = [
    Buffer.from(JSON.stringify(ready)),
    Uint8Array.from(Buffer.from(JSON.stringify(pong))).buffer,
    [bytes.subarray(0, 8), bytes.subarray(8)],
  ];
  const parse = spyOn(JSON, "parse");
  try {
    const decoded = frames.map((raw) => {
      parseListenerReadyMessage(raw);
      parseServerLifecycleMessage(raw);
      const frame = decodeListenerFrame(raw);
      expect(decodeListenerFrame(raw)).toBe(frame);
      return frame;
    });
    expect(parse).toHaveBeenCalledTimes(3);
    expect(decodeListenerFrame(bytes.toString()).command).toEqual(sync);
    expect(parse).toHaveBeenCalledTimes(4);
    expect(decoded[0]?.lifecycle).toEqual(ready);
    expect(decoded[1]?.lifecycle).toEqual(pong);
    expect(decoded[2]).toMatchObject({ command: sync, scope });
    expect(
      decodeListenerFrame(Buffer.alloc(MAX_INBOUND_FRAME_BYTES + 1)).command,
    ).toBeNull();
    expect(parse).toHaveBeenCalledTimes(4);
  } finally {
    parse.mockRestore();
  }
});

test("large validated payloads produce bounded debug text and redacted event data", () => {
  const large = "x".repeat(100_000);
  const input = {
    type: "input",
    runtime: { agent_id: large, conversation_id: large },
    payload: {
      kind: "create_message",
      messages: Array.from({ length: 4000 }, () => ({
        token: "sensitive",
        content: large,
      })),
    },
  };
  expect(summarizeV2Command(input).length).toBeLessThan(400);
  const logged = JSON.stringify(redactWsEventForLogging(input));
  expect(logged.length).toBeLessThan(32_768);
  expect(logged).not.toContain("sensitive");
  expect(logged).not.toContain(large);
});
