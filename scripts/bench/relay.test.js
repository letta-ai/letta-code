import { expect, test } from "bun:test";
import { once } from "node:events";
import WebSocket from "ws";
import { startRelay } from "./relay.js";

test("registers a durable connection, matches paired generations and pongs across a real socket", async () => {
  const relay = await startRelay({
    seed: 37,
    paired: true,
    onFrame() {},
    backend() {
      throw Error("Unexpected backend request");
    },
  });
  try {
    const res = await fetch(`${relay.baseUrl}/v1/environments/register`, {
      method: "POST",
      body: JSON.stringify({ deviceId: "device", connectionName: "fixture" }),
    });
    const registration = await res.json();
    expect(registration.connectionId).toMatch(/^conn-/);
    expect(registration.supportsPairedListenerGenerations).toBe(true);
    const socket = new WebSocket(
      registration.wsUrl +
        "?channel=control&connectionGeneration=g&connectionAttempt=2",
    );
    const [ready] = await once(socket, "message");
    expect(JSON.parse(ready)).toEqual({
      type: "listener_ready",
      connection_generation: "g",
      connection_attempt: 2,
    });
    const pong = once(socket, "message");
    socket.send('{"type":"ping"}');
    expect(JSON.parse((await pong)[0])).toEqual({ type: "pong" });
    const closed = once(socket, "close");
    relay.disconnect();
    expect((await closed)[0]).toBe(1006);
  } finally {
    await relay.close();
  }
});
