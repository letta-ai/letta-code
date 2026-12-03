import { once } from "node:events";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

function paceReads(socket, bytesPerSecond, entry) {
  let next = 0;
  let timer;
  entry.readBytes = 0;
  entry.readPauses = 0;
  const burstMs = (64 * 1024 * 1000) / bytesPerSecond;
  function resume() {
    const delay = next - performance.now();
    if (delay > 1) {
      timer = setTimeout(resume, delay);
    } else {
      timer = undefined;
      socket.resume();
    }
  }
  socket.once("close", () => clearTimeout(timer));
  return (bytes) => {
    const now = performance.now();
    entry.readBytes += bytes;
    next = Math.max(now - burstMs, next) + (1000 * bytes) / bytesPerSecond;
    if (!timer && next > now + 1) {
      socket.pause();
      entry.readPauses++;
      timer = setTimeout(resume, next - now);
    }
  };
}

export async function startRelay({
  seed,
  paired,
  backend,
  onFrame,
  streamBytesPerSecond,
}) {
  const sockets = new Map();
  const connections = [];
  const errors = [];
  const connectionId = `conn-bench-${seed}`;
  let registrations = 0;
  let generation = 0;
  let identity;
  let streamGeneration = 0;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, baseUrl);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
      response.setHeader("content-type", "application/json");
      if (
        request.method === "POST" &&
        url.pathname === "/v1/environments/register"
      ) {
        if (!body.deviceId || !body.connectionName)
          throw Error("Invalid registration");
        registrations++;
        response.end(
          JSON.stringify({
            connectionId,
            wsUrl: `${baseUrl.replace("http:", "ws:")}/relay`,
            supportsSplitStatusChannels: paired,
            supportsPairedListenerGenerations: paired,
          }),
        );
      } else {
        await backend({ request, response, url, body, connectionId });
      }
    } catch (error) {
      errors.push(error.message);
      if (!response.headersSent) response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  const ws = new WebSocketServer({
    server,
    path: "/relay",
    perMessageDeflate: false,
  });
  ws.on("connection", (socket, request) => {
    const query = new URL(request.url, baseUrl).searchParams;
    const channel = query.get("channel") ?? "control";
    const pair = query.get("connectionGeneration");
    const attempt = Number(query.get("connectionAttempt"));
    if (
      paired &&
      (!pair || !(attempt > 0) || (channel === "stream" && pair !== identity))
    ) {
      socket.close(1008, "Mismatched listener pair");
      return;
    }
    if (channel === "control") {
      generation++;
      identity = pair;
    } else streamGeneration = generation;
    const current = generation;
    sockets.set(channel, socket);
    const entry = {
      channel,
      generation: current,
      pair,
      attempt,
      openMs: performance.now(),
    };
    connections.push(entry);
    const pace =
      streamBytesPerSecond && (!paired || channel === "stream")
        ? paceReads(socket, streamBytesPerSecond, entry)
        : null;
    socket.on("error", (error) => errors.push(error.message));
    socket.on("close", (code) => {
      entry.closeMs = performance.now();
      entry.code = code;
      if (sockets.get(channel) === socket) sockets.delete(channel);
    });
    socket.on("message", (raw) => {
      try {
        pace?.(raw.length);
        const frame = JSON.parse(raw);
        if (frame.type === "ping")
          socket.send(JSON.stringify({ type: "pong" }));
        else if (generation !== current)
          errors.push(`Frame from stale listener generation ${current}`);
        else onFrame(frame, current, channel);
      } catch (error) {
        errors.push(error.message);
      }
    });
    if (paired)
      socket.send(
        JSON.stringify({
          type: "listener_ready",
          connection_generation: query.get("connectionGeneration"),
          connection_attempt: Number(query.get("connectionAttempt")),
        }),
      );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    connectionId,
    connections,
    errors,
    get registrations() {
      return registrations;
    },
    get generation() {
      return generation;
    },
    get ready() {
      return (
        sockets.has("control") &&
        (!paired || (sockets.has("stream") && streamGeneration === generation))
      );
    },
    send(frame) {
      const socket = sockets.get("control");
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(frame));
      return true;
    },
    disconnect() {
      sockets.get("control").terminate();
    },
    async close() {
      for (const socket of ws.clients) socket.terminate();
      ws.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
